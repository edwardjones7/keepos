import os from "node:os";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "./config.ts";
import { log } from "./log.ts";
import type { KillResult, StopServiceResult, SystemInfo } from "./web-types.ts";

/**
 * Hardware, OS and live resource use of the machine Rook runs on, for the dashboard's
 * System tab. Linux is the real target (the server); on Windows (development) the fields
 * Node can report itself are filled and the rest are left out. Nothing here throws:
 * a missing tool or file just means a missing field.
 */

const exec = promisify(execFile);
const isLinux = process.platform === "linux";

async function cmd(file: string, args: string[], timeout = 3000): Promise<string> {
  try {
    return (await exec(file, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true })).stdout.trim();
  } catch {
    return "";
  }
}
const read = (p: string) => fs.readFile(p, "utf8").then((s) => s.trim(), () => "");

// ---------- slow-changing facts, cached ----------

type Static = Pick<SystemInfo, "software"> & {
  os: string;
  model?: string;
  virtualization?: string;
  physicalCores: number;
  gpuNames: SystemInfo["gpus"];
  hasNvidia: boolean;
};
let staticCache: { at: number; v: Static } | undefined;
const STATIC_TTL = 10 * 60_000;

async function osName(): Promise<string> {
  if (isLinux) {
    const rel = await read("/etc/os-release");
    const pretty = rel.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1];
    if (pretty) return pretty;
  }
  if (process.platform === "win32") {
    const caption = await cmd("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).Caption"]);
    if (caption) return caption;
  }
  return `${os.type()} ${os.release()}`;
}

async function machineModel(): Promise<string | undefined> {
  if (!isLinux) return undefined;
  const [vendor, product, version] = await Promise.all(
    ["sys_vendor", "product_name", "product_version"].map((f) => read(`/sys/class/dmi/id/${f}`)),
  );
  const junk = /^(to be filled|default string|system product name|not specified|none|0+)$/i;
  const parts = [vendor, product, version].filter((p) => p && !junk.test(p));
  return parts.length ? [...new Set(parts)].join(" ") : undefined;
}

async function physicalCores(): Promise<number> {
  if (!isLinux) return os.cpus().length;
  const info = await read("/proc/cpuinfo");
  const pairs = new Set<string>();
  let phys = "0";
  for (const line of info.split("\n")) {
    const [k, v] = line.split(":").map((s) => s?.trim());
    if (k === "physical id") phys = v;
    if (k === "core id") pairs.add(`${phys}:${v}`);
  }
  return pairs.size || os.cpus().length;
}

async function gpus(): Promise<{ list: SystemInfo["gpus"]; nvidia: boolean }> {
  const nv = await cmd("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"]);
  if (nv) return { nvidia: true, list: nv.split("\n").map((l) => { const [name, driver] = l.split(",").map((s) => s.trim()); return { name, vendor: "NVIDIA", driver }; }) };
  if (isLinux) {
    const pci = await cmd("lspci", []);
    const list = pci
      .split("\n")
      .filter((l) => /VGA|3D controller|Display controller/i.test(l))
      .map((l) => {
        const name = l.replace(/^\S+\s+[^:]+:\s*/, "").replace(/\s*\(rev [^)]+\)$/, "");
        const vendor = name.match(/^(Intel|NVIDIA|Advanced Micro Devices|AMD|ASPEED|Matrox|VMware|Red Hat)/i)?.[1];
        return { name, vendor };
      });
    return { nvidia: false, list };
  }
  return { nvidia: false, list: [] };
}

async function loadStatic(): Promise<Static> {
  if (staticCache && Date.now() - staticCache.at < STATIC_TTL) return staticCache.v;
  const [osN, model, virt, cores, g, claude, tailscale, commit] = await Promise.all([
    osName(),
    machineModel(),
    isLinux ? cmd("systemd-detect-virt", []) : Promise.resolve(""),
    physicalCores(),
    gpus(),
    cmd(config.claudeBin, ["--version"], 8000),
    cmd("tailscale", ["version"]),
    cmd("git", ["-C", config.root, "log", "-1", "--format=%h%x09%s"]),
  ]);
  const [rookCommit, rookCommitSubject] = commit ? commit.split("\t") : [];
  const v: Static = {
    os: osN,
    model,
    virtualization: virt && virt !== "none" ? virt : undefined,
    physicalCores: cores,
    gpuNames: g.list,
    hasNvidia: g.nvidia,
    software: {
      node: process.version,
      claude: claude.split("\n")[0] || undefined,
      tailscale: tailscale.split("\n")[0] || undefined,
      rookCommit: rookCommit || undefined,
      rookCommitSubject: rookCommitSubject || undefined,
    },
  };
  staticCache = { at: Date.now(), v };
  return v;
}

// ---------- live readings ----------

type CpuTimes = Array<{ idle: number; total: number }>;
let lastCpu: { at: number; times: CpuTimes } | undefined;

const cpuTimes = (): CpuTimes =>
  os.cpus().map((c) => {
    const t = c.times;
    return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq };
  });

/** Usage since the previous poll; on the first call (or after a long gap) sample over 400ms. */
async function cpuUsage(): Promise<{ total: number; perThread: number[] }> {
  let prev = lastCpu;
  if (!prev || Date.now() - prev.at > 30_000) {
    prev = { at: Date.now(), times: cpuTimes() };
    await new Promise((r) => setTimeout(r, 400));
  }
  const now = cpuTimes();
  lastCpu = { at: Date.now(), times: now };
  const perThread = now.map((c, i) => {
    const p = prev!.times[i];
    const dt = c.total - (p?.total ?? 0);
    return dt > 0 ? Math.max(0, Math.min(100, 100 * (1 - (c.idle - (p?.idle ?? 0)) / dt))) : 0;
  });
  const total = perThread.length ? perThread.reduce((a, b) => a + b, 0) / perThread.length : 0;
  return { total: Math.round(total * 10) / 10, perThread: perThread.map((n) => Math.round(n)) };
}

async function memory(): Promise<SystemInfo["memory"]> {
  if (isLinux) {
    const info = await read("/proc/meminfo");
    const kb = (k: string) => Number(info.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] ?? 0) * 1024;
    const total = kb("MemTotal");
    if (total) {
      const available = kb("MemAvailable");
      return { totalBytes: total, availableBytes: available, usedBytes: total - available, swapTotalBytes: kb("SwapTotal"), swapUsedBytes: kb("SwapTotal") - kb("SwapFree") };
    }
  }
  const total = os.totalmem();
  const free = os.freemem();
  return { totalBytes: total, availableBytes: free, usedBytes: total - free, swapTotalBytes: 0, swapUsedBytes: 0 };
}

async function disks(): Promise<SystemInfo["disks"]> {
  if (isLinux) {
    const out = await cmd("df", ["-kPT", "-x", "tmpfs", "-x", "devtmpfs", "-x", "squashfs", "-x", "overlay", "-x", "efivarfs"]);
    const rows = out.split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length >= 7);
    const seen = new Set<string>();
    return rows
      .filter(([device]) => device.startsWith("/dev/") && !seen.has(device) && seen.add(device))
      .map(([device, fsType, size, used, , , ...mount]) => ({ device, fs: fsType, mount: mount.join(" "), sizeBytes: Number(size) * 1024, usedBytes: Number(used) * 1024 }));
  }
  try {
    const root = process.platform === "win32" ? "C:\\" : "/";
    const s = await fs.statfs(root);
    return [{ mount: root, device: root, fs: "", sizeBytes: s.blocks * s.bsize, usedBytes: (s.blocks - s.bfree) * s.bsize }];
  } catch {
    return [];
  }
}

async function temps(): Promise<SystemInfo["temps"]> {
  if (!isLinux) return [];
  const out: SystemInfo["temps"] = [];
  // hwmon gives the useful labels (CPU package, cores, NVMe); thermal zones are the fallback.
  const hw = await fs.readdir("/sys/class/hwmon").catch(() => [] as string[]);
  for (const h of hw) {
    const dir = `/sys/class/hwmon/${h}`;
    const chip = await read(`${dir}/name`);
    const files = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => /^temp\d+_input$/.test(f));
    for (const f of files) {
      const milli = Number(await read(`${dir}/${f}`));
      if (!milli) continue;
      const label = (await read(`${dir}/${f.replace("_input", "_label")}`)) || chip;
      out.push({ label: label === chip ? chip : `${chip} ${label}`, c: Math.round(milli / 100) / 10 });
    }
  }
  if (!out.length) {
    const zones = (await fs.readdir("/sys/class/thermal").catch(() => [] as string[])).filter((z) => z.startsWith("thermal_zone"));
    for (const z of zones) {
      const milli = Number(await read(`/sys/class/thermal/${z}/temp`));
      if (milli) out.push({ label: (await read(`/sys/class/thermal/${z}/type`)) || z, c: Math.round(milli / 100) / 10 });
    }
  }
  return out.slice(0, 16);
}

function cpuTemp(t: SystemInfo["temps"]): number | undefined {
  const pick = t.find((x) => /package id|tctl|tdie|cpu|x86_pkg_temp|k10temp/i.test(x.label)) ?? t.find((x) => /coretemp/i.test(x.label));
  return pick?.c;
}

async function gpuLive(s: Static): Promise<SystemInfo["gpus"]> {
  if (!s.hasNvidia) return s.gpuNames;
  const out = await cmd("nvidia-smi", ["--query-gpu=name,driver_version,memory.total,memory.used,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"]);
  if (!out) return s.gpuNames;
  return out.split("\n").map((l) => {
    const [name, driver, memT, memU, util, temp] = l.split(",").map((x) => x.trim());
    const n = (x: string) => (x && !isNaN(Number(x)) ? Number(x) : undefined);
    return { name, vendor: "NVIDIA", driver, memTotalMB: n(memT), memUsedMB: n(memU), utilPct: n(util), tempC: n(temp) };
  });
}

async function network(): Promise<SystemInfo["network"]> {
  const out: SystemInfo["network"] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    const ext = (addrs ?? []).filter((a) => !a.internal);
    if (!ext.length) continue;
    const addresses = ext.map((a) => a.address);
    const tailscale = /^tailscale|^utun/i.test(name) || addresses.some((a) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a));
    const mac = ext.find((a) => a.mac && a.mac !== "00:00:00:00:00:00")?.mac;
    let rxBytes: number | undefined;
    let txBytes: number | undefined;
    if (isLinux) {
      rxBytes = Number(await read(`/sys/class/net/${name}/statistics/rx_bytes`)) || undefined;
      txBytes = Number(await read(`/sys/class/net/${name}/statistics/tx_bytes`)) || undefined;
    }
    out.push({ name, addresses, mac, rxBytes, txBytes, tailscale: tailscale || undefined });
  }
  return out.sort((a, b) => Number(!!b.tailscale) - Number(!!a.tailscale) || a.name.localeCompare(b.name));
}

// ---------- processes (Linux) ----------

/**
 * Per-process CPU like `top`: CPU ticks used since the previous poll, divided by elapsed time.
 * `ps` %CPU is a lifetime average, which makes short-lived busy processes look idle and
 * long-idle ones look busy, so it's not used.
 */
const CLK_TCK = 100; // USER_HZ, 100 on every mainstream Linux build
const PAGE = 4096;
let lastProc: { at: number; ticks: Map<number, number> } | undefined;
let users: Promise<Map<string, string>> | undefined;
let bootTimeMs: number | undefined;

async function userName(uid: string): Promise<string> {
  // One shared read: the first poll asks for 25 names at once, and a half-filled map would hand back bare UIDs.
  users ??= read("/etc/passwd").then((txt) => {
    const m = new Map<string, string>();
    for (const line of txt.split("\n")) {
      const [name, , id] = line.split(":");
      if (name && id) m.set(id, name);
    }
    return m;
  });
  return (await users).get(uid) ?? uid;
}

function tagFor(name: string, command: string, pid: number, cwd: string): SystemInfo["processes"][number]["tag"] {
  // The service runs as `node ... src/index.ts` from the repo folder, so match on its working directory.
  if (pid === process.pid || (name === "node" && cwd === config.root) || /rook-mcp/.test(command)) return "rook";
  if (name === "claude" || /\/claude(\s|$)/.test(command)) return "claude";
  if (/^tailscale/.test(name)) return "tailscale";
  if (/^(gnome-|Xwayland|Xorg|gdm|pipewire|wireplumber|mutter|ibus|evolution|tracker)/.test(name)) return "desktop";
  if (/^(systemd|kworker|ksoftirqd|rcu_|kthreadd|migration|snapd|dbus|NetworkManager|polkitd|udisksd|cron|rsyslogd|irq\/)/.test(name)) return "system";
  return undefined;
}

interface ProcRaw { pid: number; ppid: number; name: string; ticks: number; startTicks: number; rssPages: number; uid: string }

async function readProcs(): Promise<ProcRaw[]> {
  const pids = (await fs.readdir("/proc").catch(() => [] as string[])).filter((d) => /^\d+$/.test(d));
  const out = await Promise.all(
    pids.map(async (d): Promise<ProcRaw | undefined> => {
      const stat = await read(`/proc/${d}/stat`);
      if (!stat) return undefined;
      // The name is in parentheses and may contain spaces or ")", so split after the last ")".
      const close = stat.lastIndexOf(")");
      const name = stat.slice(stat.indexOf("(") + 1, close);
      const f = stat.slice(close + 2).split(" "); // f[0] is field 3 (state)
      const status = await read(`/proc/${d}/status`);
      return {
        pid: Number(d),
        ppid: Number(f[1]),
        name,
        ticks: Number(f[11]) + Number(f[12]), // utime + stime
        startTicks: Number(f[19]),
        rssPages: Number(f[21]),
        uid: status.match(/^Uid:\s+(\d+)/m)?.[1] ?? "?",
      };
    }),
  );
  return out.filter((p): p is ProcRaw => Boolean(p));
}

async function processes(): Promise<{ list: SystemInfo["processes"]; count: number; kernel: number }> {
  if (!isLinux) return { list: [], count: 0, kernel: 0 };
  bootTimeMs ??= Number((await read("/proc/stat")).match(/^btime (\d+)/m)?.[1] ?? 0) * 1000;
  let prev = lastProc;
  let now = await readProcs();
  if (!prev || Date.now() - prev.at > 30_000) {
    prev = { at: Date.now(), ticks: new Map(now.map((p) => [p.pid, p.ticks])) };
    await new Promise((r) => setTimeout(r, 500));
    now = await readProcs();
  }
  const at = Date.now();
  const dtSec = Math.max(0.1, (at - prev.at) / 1000);
  lastProc = { at, ticks: new Map(now.map((p) => [p.pid, p.ticks])) };

  // Kernel threads (kworker, rcu_preempt...) use no memory of their own and can't be ended, so they're
  // counted, not listed. Everything else is grouped by name, service and user: the live browser alone
  // is ten chrome processes, which read as one thing.
  const user = now.filter((p) => p.pid !== 2 && p.ppid !== 2);
  const detailed = await Promise.all(
    user.map(async (p) => {
      const cmdline = (await read(`/proc/${p.pid}/cmdline`)).replace(/\0+/g, " ").trim();
      if (!cmdline) return undefined; // a kernel thread that slipped through, or already gone
      const unit = await unitOf(p.pid);
      const command = cmdline.slice(0, 400);
      return {
        pid: p.pid,
        user: await userName(p.uid),
        name: p.name,
        command,
        cpuPct: ((p.ticks - (prev!.ticks.get(p.pid) ?? p.ticks)) / CLK_TCK / dtSec) * 100,
        memBytes: p.rssPages * PAGE,
        startedAt: Math.round(bootTimeMs! + (p.startTicks / CLK_TCK) * 1000),
        unit,
        keep: keepReason(p, cmdline, unit),
        raw: p,
      };
    }),
  );
  const groups = new Map<string, NonNullable<(typeof detailed)[number]>[]>();
  for (const d of detailed) {
    if (!d) continue;
    const key = `${d.name}|${d.unit?.scope ?? ""}:${d.unit?.name ?? ""}|${d.user}`;
    groups.get(key)?.push(d) ?? groups.set(key, [d]);
  }
  const round = (n: number) => Math.round(n * 10) / 10;
  const ranked = [...groups.values()]
    .map((members) => {
      members.sort((a, b) => b.cpuPct - a.cpuPct || b.memBytes - a.memBytes);
      return { members, cpu: members.reduce((n, m) => n + m.cpuPct, 0), mem: members.reduce((n, m) => n + m.memBytes, 0) };
    })
    .sort((a, b) => b.cpu - a.cpu || b.mem - a.mem)
    .slice(0, 25);

  const list = await Promise.all(
    ranked.map(async ({ members, cpu, mem }) => {
      const top = members[0];
      const cwd = top.name === "node" ? await fs.readlink(`/proc/${top.pid}/cwd`).catch(() => "") : "";
      return {
        pid: top.pid,
        user: top.user,
        name: top.name,
        command: top.command,
        cpuPct: round(cpu),
        memBytes: mem,
        startedAt: Math.min(...members.map((m) => m.startedAt)),
        tag: top.unit?.scope === "system" && top.unit.name === "rook.service" ? ("rook" as const) : tagFor(top.name, top.command, top.pid, cwd),
        unit: top.unit,
        // Kept only when every member is: a group with one endable process still offers End.
        keep: members.every((m) => m.keep) ? top.keep : undefined,
        members: members.length > 1
          ? members.map((m) => ({ pid: m.pid, command: m.command, cpuPct: round(m.cpuPct), memBytes: m.memBytes, startedAt: m.startedAt, keep: m.keep }))
          : undefined,
      };
    }),
  );
  return { list, count: now.length, kernel: now.length - user.length + detailed.filter((d) => !d).length };
}

export async function systemInfo(): Promise<SystemInfo> {
  const s = await loadStatic();
  const [cpu, mem, dsk, tmp, gpu, net, procs] = await Promise.all([cpuUsage(), memory(), disks(), temps(), gpuLive(s), network(), processes()]);
  const cpus = os.cpus();
  const uptimeSec = Math.round(os.uptime());
  const mu = process.memoryUsage();
  return {
    sampledAt: Date.now(),
    host: {
      hostname: os.hostname(),
      os: s.os,
      kernel: os.release(),
      arch: os.arch(),
      platform: process.platform,
      model: s.model,
      virtualization: s.virtualization,
      bootedAt: Date.now() - uptimeSec * 1000,
      uptimeSec,
      timezone: config.timezone,
    },
    cpu: {
      model: (cpus[0]?.model ?? "Unknown").replace(/\s+/g, " ").trim(),
      cores: s.physicalCores,
      threads: cpus.length,
      mhz: cpus[0]?.speed || undefined,
      usagePct: cpu.total,
      perThreadPct: cpu.perThread,
      load: os.loadavg().map((n) => Math.round(n * 100) / 100) as [number, number, number],
      tempC: cpuTemp(tmp),
    },
    memory: mem,
    disks: dsk,
    gpus: gpu,
    network: net,
    temps: tmp,
    software: s.software,
    process: { pid: process.pid, rssBytes: mu.rss, heapUsedBytes: mu.heapUsed, uptimeSec: Math.round(process.uptime()) },
    processes: procs.list,
    processCount: procs.count,
    kernelThreads: procs.kernel,
  };
}

// ---------- ending processes and services (the dashboard's Running now list) ----------

/**
 * What the dashboard refuses to end. Killing any of these either takes the machine off the
 * network (so the owner can't reach it to undo anything), crashes the OS, or kills KeepOS itself.
 * The same check runs on the server for every request, so the list in the page is only a hint.
 */
const KEEP_UNITS: Record<string, string> = {
  "rook.service": "This is KeepOS itself. Use Stop in the chat to end a reply.",
  "tailscaled.service": "Tailscale is how you reach this machine and the dashboard.",
  "ssh.service": "SSH is the way back in if anything goes wrong.",
  "sshd.service": "SSH is the way back in if anything goes wrong.",
  "dbus.service": "The system message bus. The OS stops working without it.",
  "dbus-broker.service": "The system message bus. The OS stops working without it.",
  "NetworkManager.service": "Networking. Ending it takes the machine offline.",
  "wpa_supplicant.service": "Wi-Fi. Ending it can take the machine offline.",
  "systemd-resolved.service": "DNS. Rook can't reach anything without it.",
  "polkit.service": "Needed for sudo-style permission checks.",
  "cron.service": "Runs scheduled system tasks.",
};
const KEEP_NAMES = /^(systemd|systemd-.+|\(sd-pam\)|dbus-daemon|dbus-broker|sshd|tailscaled|NetworkManager|wpa_supplicant|init|kthreadd)$/;

type Unit = NonNullable<SystemInfo["processes"][number]["unit"]>;

/** The service a process runs under, from its cgroup. Only the owner's own user units are named, since those are the only ones we can stop. */
async function unitOf(pid: number): Promise<Unit | undefined> {
  const cg = (await read(`/proc/${pid}/cgroup`)).split("\n").find((l) => l.startsWith("0::"))?.slice(3) ?? "";
  const parts = cg.split("/").filter(Boolean);
  const name = [...parts].reverse().find((x) => x.endsWith(".service") && !/^user@\d+\.service$/.test(x));
  if (!name) return undefined;
  if (parts[0] === "system.slice") return { name, scope: "system" };
  const uid = parts.find((x) => /^user@\d+\.service$/.test(x))?.match(/\d+/)?.[0];
  return uid && Number(uid) === process.getuid?.() ? { name, scope: "user" } : undefined;
}

function keepReason(p: Pick<ProcRaw, "pid" | "ppid" | "name">, cmdline: string, unit: Unit | undefined): string | undefined {
  if (p.pid === process.pid) return KEEP_UNITS["rook.service"];
  if (unit?.scope === "system" && unit.name === "rook.service") return "Part of KeepOS (a reply in progress, or Rook's browser). Use Stop in the chat to end a reply.";
  if (p.pid === 1) return "The first process of the OS. Ending it shuts the machine down.";
  if (p.pid === 2 || p.ppid === 2 || !cmdline) return "Part of the Linux kernel.";
  if (unit?.scope === "system" && KEEP_UNITS[unit.name]) return KEEP_UNITS[unit.name];
  if (unit?.scope === "system" && /^systemd-/.test(unit.name)) return "A core part of the OS.";
  if (KEEP_NAMES.test(p.name)) return "A core part of the OS.";
  return undefined;
}

/** Runs a command, falling back to passwordless sudo when Rook's user isn't allowed to (root's processes). */
async function privileged(file: string, args: string[]): Promise<void> {
  try {
    await exec(file, args, { timeout: 15_000 });
  } catch (err) {
    if (process.getuid?.() === 0) throw err;
    await exec("sudo", ["-n", file, ...args], { timeout: 15_000 });
  }
}

async function alive(pid: number, startTicks: number): Promise<boolean> {
  const stat = await read(`/proc/${pid}/stat`);
  if (!stat) return false;
  const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return f[0] !== "Z" && Number(f[19]) === startTicks; // a zombie is already dead, a new start time is a new process
}

/**
 * Ends one process: SIGTERM so it can clean up, or SIGKILL when `force`. The page sends the name
 * and start time it showed, so a PID that's been reused since the last poll is never hit.
 */
export async function killProcess(pid: number, expect: { name: string; startedAt: number }, force: boolean): Promise<KillResult> {
  if (!isLinux) throw new Error("Ending processes only works on the Linux server.");
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("bad PID");
  const raw = (await readProcs()).find((p) => p.pid === pid);
  bootTimeMs ??= Number((await read("/proc/stat")).match(/^btime (\d+)/m)?.[1] ?? 0) * 1000;
  if (!raw) return { ok: true, gone: true, message: "It had already ended." };
  const cmdline = (await read(`/proc/${pid}/cmdline`)).replace(/\0+/g, " ").trim();
  const unit = await unitOf(pid);
  const keep = keepReason(raw, cmdline, unit);
  if (keep) throw new Error(keep);
  const startedAt = Math.round(bootTimeMs + (raw.startTicks / CLK_TCK) * 1000);
  if (raw.name !== expect.name || Math.abs(startedAt - expect.startedAt) > 2000) {
    return { ok: true, gone: true, message: "That process already ended (its PID now belongs to something else)." };
  }

  const signal = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return { ok: true, gone: true, message: "It had already ended." };
    if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    await privileged("kill", ["-s", force ? "KILL" : "TERM", String(pid)]).catch(() => {
      throw new Error(`Not allowed to end ${raw.name}: it belongs to another user and sudo needs a password.`);
    });
  }
  log.info(`dashboard: sent ${signal} to ${raw.name} (pid ${pid})`);
  for (let i = 0; i < 15; i++) {
    if (!(await alive(pid, raw.startTicks))) {
      const back = unit ? ` It runs as ${unit.name}, so it may start again; stop the service to keep it off.` : "";
      return { ok: true, gone: true, message: `Ended ${raw.name}.${back}` };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: true, gone: false, message: `${raw.name} is still running. Force it to end it straight away.` };
}

/**
 * Stops a systemd service, and with `disable` keeps it from starting at boot too. Ending the
 * process alone doesn't stick for a service with Restart= set, which is most of them.
 */
export async function stopService(name: string, scope: Unit["scope"], disable: boolean): Promise<StopServiceResult> {
  if (!isLinux) throw new Error("Services only exist on the Linux server.");
  if (!/^[\w@.:-]+\.service$/.test(name)) throw new Error("bad service name");
  if (scope !== "system" && scope !== "user") throw new Error("bad scope");
  if (scope === "system" && (KEEP_UNITS[name] || /^(systemd-|user@)/.test(name))) throw new Error(KEEP_UNITS[name] ?? "A core part of the OS.");
  const args = disable ? ["disable", "--now", name] : ["stop", name];
  if (scope === "user") {
    // Rook runs as a system service, so it has no session bus of its own: point systemctl at the owner's.
    const uid = process.getuid?.();
    await exec("systemctl", ["--user", ...args], {
      timeout: 30_000,
      env: { ...process.env, XDG_RUNTIME_DIR: `/run/user/${uid}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus` },
    });
  } else {
    await privileged("systemctl", args).catch((err) => {
      throw new Error(`Couldn't stop ${name}: ${((err as { stderr?: string }).stderr || (err as Error).message).trim()}`);
    });
  }
  log.info(`dashboard: ${disable ? "disabled" : "stopped"} ${scope} service ${name}`);
  return { ok: true, message: disable ? `Stopped ${name}. It won't start at boot either.` : `Stopped ${name}. It will start again at the next boot.` };
}

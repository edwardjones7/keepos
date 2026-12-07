# iPhone automations: Rook reacts to your day

Each automation POSTs to Rook when something happens on your phone (alarm off, CarPlay, arriving somewhere). Every event also tells Rook where you are (src/presence.ts): every run sees "driving since 5:10" or "at the gym", and ordinary messages wait while you drive, sleep or have a Focus on. Some events also run a short Rook turn and the phone reads the reply out loud. If Rook has nothing worth saying, the reply is empty and the phone says nothing.

The dashboard's **Presence** page has every URL below with Copy buttons, the token, and when each automation last fired.

## What you need

From the server's `.env` (`ssh you@your-server`, then `grep -E 'WEB_HOST|ASK_TOKEN|VOICE_PORT' ~/rook/.env`):

- `WEB_HOST`: the server's Tailscale IP (100.x.y.z). Your phone must be on Tailscale.
- `ASK_TOKEN`: the token. It's the same one the "Ask Rook" Siri shortcut uses.
- `VOICE_PORT`: 8788 unless you changed it.

The URL for an event is `http://<WEB_HOST>:8788/event/<name>`, where `<name>` is a file in `events/`. Use `http://`, not `https://`.

## The events

| Event | URL ends in | Trigger in Shortcuts | Speaks |
|---|---|---|---|
| Morning brief | `/event/wake` | Alarm → Is Stopped → your wake-up alarm | yes |
| Heading out | `/event/car` | CarPlay → Connects | yes |
| Parked | `/event/car-off` | CarPlay → Disconnects | no |
| Home | `/event/home` | Arrive → Home | yes |
| Left home | `/event/leave` | Leave → Home | no |
| Campus | `/event/campus` | Arrive → your campus (pick it on the map) | yes |
| Gym | `/event/gym` | Arrive → your gym | no |
| Focus | `/event/focus` | Focus → each Focus, turns on and turns off. Body: the Focus name, or `off` | no |
| Health | `/event/health` | Time of Day → 9:00 AM daily. Body: JSON, see below | no |

The ones that don't speak only update where you are; they need no Speak or Play step.

## Build one (iOS 17/18)

1. Shortcuts app → **Automation** tab → **+** (or **New Automation**).
2. Pick the trigger from the table and set its options. Tap **Next**.
3. Choose **Run Immediately** and turn **Notify When Run** off. (For Arrive automations, iOS may still ask you to confirm on some versions.)
4. **New Blank Automation**, then add these actions:
   1. **Get Contents of URL**
      - URL: `http://<WEB_HOST>:8788/event/wake`
      - Tap the arrow to show more: Method **POST**.
      - Headers: add `Authorization` with value `Bearer <ASK_TOKEN>` (the word Bearer, a space, then the token).
      - Request Body: leave it off.
   2. **Speak Text**, with input set to **Contents of URL**.

   Or in Rook's own voice: add `?voice=rook` to the end of the URL, and instead of Speak Text add **If** (Contents of URL *has any value*) → **Play Sound** with Contents of URL. The reply comes back as audio.
5. Tap **Done**.

To test without waiting for the trigger, open the automation and tap the play button at the bottom.

Repeat for each event, changing only the trigger and the end of the URL.

## Good to know

- A reply takes 10 to 40 seconds: Rook waits its turn behind anything else it's doing. Shortcuts waits for it.
- Each event has a cooldown, so CarPlay reconnecting at every stop doesn't run Rook again. Inside the cooldown, or in the event's quiet hours, the phone says nothing. Both are set in the event's file.
- `wake` and `home` also send the reply to Telegram, in case you didn't catch it.
- Error 401 means the token or the `Bearer ` prefix is wrong. Error 404 means the event name in the URL doesn't match a file in `events/`. A timeout usually means Tailscale is off on the phone.

## Health

A daily automation at 9 AM reads Apple Health and POSTs it as JSON to `/event/health`. Keys (any case; numbers or text): `sleep` (hours, or minutes if over 24), `steps`, `restingHR`, `hrv`, `activeKcal`, `workouts`. Build it with **Find Health Samples** + **Calculate Statistics** for each number (sleep: Sleep Analysis, Asleep, last 1 day, Sum of Duration in minutes), then **Get Contents of URL** with Request Body JSON. The numbers go into every Rook run's context, the Presence page's chart, and `Agents/Milo/Health Log.md`.

## Add your own

Add `events/<name>.md` in the Rook repo and pull it on the server (no restart needed), then point a new automation at `/event/<name>`:

```markdown
---
cooldown: 60      # minutes before it can run again (default 30)
place: library    # arriving here sets where you are (optional)
quiet: 23-7       # local hours when it stays silent (optional)
notify: false     # true = also send the reply to Telegram
weather: false    # true = give Rook the current weather
---
What Rook should do when this happens. End with when to stay silent.
```

The automation can also send a short text body (for example which Focus turned on). In Get Contents of URL, set Request Body to JSON and add a Text field; Rook sees it as extra context.

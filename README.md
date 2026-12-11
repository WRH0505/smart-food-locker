# Smart Food Locker

Web app for a food locker that drivers load and students open with a one-time QR code.

## Run

```bash
npm install
npm start
```

Open http://localhost:3000/admin (any username, password `admin`).

| Page | Who | What |
|---|---|---|
| `/locker/:id` | Driver | Opened by scanning the sticker QR on the locker. Tap the student's name to unlock. |
| `/pickup/:token` | Student | Link sent on WhatsApp. Shows the one-time QR to scan at the locker. |
| `/sim/:id` | Testing | Browser stand-in for the ESP32: servo, door sensor, OLED, QR scanner (camera or image). |
| `/admin` | Admin | Locker status, students, activity log, printable sticker QR, reset. |

## Flow

1. **Delivery:** driver taps a name, the locker unlocks. The door opens and then closes, and the locker locks.
   The server makes a random one-time code and a WhatsApp pickup link for the student.
2. **Collection:** the student shows the QR, and the scanner sends it to the server. A wrong code makes the OLED say "Try again".
   A match unlocks the door. When the door closes after that, it locks, the code is deleted, and the locker is ready again.

Locker states: `empty → delivering → occupied → collecting → empty`. If an unlocked door is never opened, it locks again after 2 minutes.
Codes expire after 24 hours.

## Settings (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | |
| `BASE_URL` | `http://localhost:PORT` | Public URL. Used in WhatsApp links and sticker QRs, so set it to an address phones can reach. |
| `ADMIN_PASSWORD` | `admin` | Admin page login |
| `DEVICE_KEY` | `dev-key` | Shared secret the locker sends in the `X-Device-Key` header |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID` | – | Optional WhatsApp Cloud API. When set, messages send automatically. When not set, the driver/admin page shows a one-tap `wa.me` link instead. |

## Device API (ESP32)

All requests need the `X-Device-Key` header. Each response is `{ "lock": "locked"|"unlocked", "oled": "text" }`.

- `GET  /api/device/:id/state` – poll about once per second
- `POST /api/device/:id/door` `{ "open": true|false }` – send on every door sensor change
- `POST /api/device/:id/scan` `{ "code": "..." }` – send each QR scan

`esp32/locker.ino` is a reference sketch for an ESP32 with a servo, reed switch, SSD1306 OLED and a UART QR scanner.

## Browser demo

`demo/index.html` is a self-contained version of the whole flow (driver phone, locker, student phone) that runs entirely in the browser with no server. Open the file directly to try it.

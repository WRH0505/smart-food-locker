// Smart Food Locker – ESP32 firmware (reference)
// Hardware: SG90/MG996R servo (lock), reed switch (door sensor), SSD1306 128x64 I2C OLED,
//           UART QR scanner module (e.g. GM65 / GM861) that prints each scan as a line of text.
// Libraries: ESP32Servo, Adafruit SSD1306, Adafruit GFX, ArduinoJson (v7)
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <ESP32Servo.h>
#include <Adafruit_SSD1306.h>

// ---- configure ----
const char* WIFI_SSID  = "your-wifi";
const char* WIFI_PASS  = "your-password";
const char* SERVER     = "http://192.168.1.50:3000";  // BASE_URL of the web app
const char* LOCKER_ID  = "L1";
const char* DEVICE_KEY = "dev-key";                   // must match DEVICE_KEY on the server

const int SERVO_PIN = 13, DOOR_PIN = 14, SCAN_RX = 16, SCAN_TX = 17;
const int LOCKED_ANGLE = 0, UNLOCKED_ANGLE = 90;

Servo servo;
Adafruit_SSD1306 oled(128, 64, &Wire, -1);
HardwareSerial scanner(2);
bool lastDoorOpen = false;
String lastLock = "";
unsigned long lastPoll = 0;
String scanBuf;

void showOled(const String& text) {
  oled.clearDisplay(); oled.setTextSize(2); oled.setTextColor(SSD1306_WHITE); oled.setCursor(0, 0);
  oled.print(text); oled.display();
}

// Apply the server's answer: {"lock":"locked|unlocked","oled":"..."}
void apply(const String& body) {
  JsonDocument doc;
  if (deserializeJson(doc, body)) return;
  String lock = doc["lock"] | "locked";
  // Never drive the bolt closed while the door is open – wait for the sensor
  if (lock != lastLock && !(lock == "locked" && lastDoorOpen)) {
    servo.write(lock == "locked" ? LOCKED_ANGLE : UNLOCKED_ANGLE);
    lastLock = lock;
  }
  showOled(doc["oled"] | "");
}

String request(const char* method, const String& path, const String& json = "") {
  HTTPClient http;
  http.begin(String(SERVER) + "/api/device/" + LOCKER_ID + path);
  http.addHeader("X-Device-Key", DEVICE_KEY);
  http.addHeader("Content-Type", "application/json");
  int code = String(method) == "GET" ? http.GET() : http.POST(json);
  String body = code > 0 ? http.getString() : "";
  http.end();
  if (code != 200) showOled("Offline\nretrying");
  return body;
}

void setup() {
  Serial.begin(115200);
  pinMode(DOOR_PIN, INPUT_PULLUP);              // reed switch to GND: LOW = closed
  servo.attach(SERVO_PIN); servo.write(LOCKED_ANGLE);
  oled.begin(SSD1306_SWITCHCAPVCC, 0x3C); showOled("Connecting");
  scanner.begin(9600, SERIAL_8N1, SCAN_RX, SCAN_TX);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) delay(300);
  lastDoorOpen = digitalRead(DOOR_PIN) == HIGH;
}

void loop() {
  // 1. Door sensor: report every change (debounced)
  bool doorOpen = digitalRead(DOOR_PIN) == HIGH;
  if (doorOpen != lastDoorOpen) {
    delay(50);
    if ((digitalRead(DOOR_PIN) == HIGH) == doorOpen) {
      lastDoorOpen = doorOpen;
      apply(request("POST", "/door", String("{\"open\":") + (doorOpen ? "true" : "false") + "}"));
    }
  }

  // 2. QR scanner: one line per scan
  while (scanner.available()) {
    char c = scanner.read();
    if (c == '\r' || c == '\n') {
      scanBuf.trim();
      if (scanBuf.length()) {
        JsonDocument d; d["code"] = scanBuf; String j; serializeJson(d, j);
        apply(request("POST", "/scan", j));
      }
      scanBuf = "";
    } else if (scanBuf.length() < 128) scanBuf += c;
  }

  // 3. Poll desired state (driver taps a name -> server says "unlocked")
  if (millis() - lastPoll > 1000) {
    lastPoll = millis();
    String body = request("GET", "/state");
    if (body.length()) apply(body);
  }
}

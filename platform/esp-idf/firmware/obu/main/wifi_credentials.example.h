/* Copy to wifi_credentials.h (ignored by git) and list the OBU's networks in priority order:
 * {SSID, password, the static IP this board takes on that network}. device_config.h includes it. */
#pragma once
#define OBU_WIFI_CREDENTIALS \
  { \
      {"YOUR_SSID", "YOUR_PASSWORD", "192.168.0.100"}, \
  }

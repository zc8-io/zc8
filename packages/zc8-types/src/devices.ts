// Device catalog helpers shared by apps/api and apps/web.

// Catalog models that are aircraft: creating one makes an aircraft in the Drones app (DECISIONS.md D54)
// -- with its registry device (telemetry) and camera -- instead of a bare registry device.
export const AIRCRAFT_MODELS = ["matrice4_t", "mini5_pro"] as const;
export const isAircraftModel = (code: string) => (AIRCRAFT_MODELS as readonly string[]).includes(code);

// How an aircraft reaches zc8 (D54, D65):
//   cloud  DJI Pilot 2 on an enterprise controller: paired once, telemetry + routes + live video on command
//   rtmp   DJI Fly (consumer aircraft, no Cloud API): only its live video, pushed over RTMP to the
//          address zc8 gives ("Stream address"), typed once into DJI Fly
export type AircraftLink = "cloud" | "rtmp";
export const AIRCRAFT_LINK: Record<(typeof AIRCRAFT_MODELS)[number], AircraftLink> = { matrice4_t: "cloud", mini5_pro: "rtmp" };
export const aircraftLink = (model: string): AircraftLink => AIRCRAFT_LINK[model as (typeof AIRCRAFT_MODELS)[number]] ?? "cloud";

// Remote controllers an aircraft can be flown with. Enterprise ones run DJI Pilot 2 and reach zc8 over
// IP (Wi-Fi or 4G); the RC-N3 has no screen or network of its own -- DJI Fly on the phone clipped to it
// streams the video. The controller isn't a device of its own: it is part of how the aircraft flies.
export const DJI_CONTROLLERS = ["rc_plus_2", "rc_plus", "rc_pro", "rc_n3"] as const;
export type DjiController = (typeof DJI_CONTROLLERS)[number];
export const DJI_CONTROLLER_NAMES: Record<DjiController, string> = {
  rc_plus_2: "DJI RC Plus 2 Enterprise",
  rc_plus: "DJI RC Plus",
  rc_pro: "DJI RC Pro Enterprise",
  rc_n3: "DJI RC-N3 (DJI Fly on a phone)",
};
export const CONTROLLERS_FOR: Record<(typeof AIRCRAFT_MODELS)[number], readonly DjiController[]> = {
  matrice4_t: ["rc_plus_2", "rc_plus", "rc_pro"],
  mini5_pro: ["rc_n3"],
};
export const controllersFor = (model: string): readonly DjiController[] => CONTROLLERS_FOR[model as (typeof AIRCRAFT_MODELS)[number]] ?? DJI_CONTROLLERS;
export const AIRCRAFT_NAMES: Record<(typeof AIRCRAFT_MODELS)[number], string> = { matrice4_t: "DJI Matrice 4T", mini5_pro: "DJI Mini 5 Pro" };

// EV chargers (DECISIONS.md D60): models added through the xEV Charging app (its OCPP identity and
// login), whose readings arrive as OCPP MeterValues.
export const CHARGER_MODELS = ["terra_ac_w22", "evlunic_pro_m", "evlunic_pro_s"] as const;
export const isChargerModel = (code: string) => (CHARGER_MODELS as readonly string[]).includes(code);

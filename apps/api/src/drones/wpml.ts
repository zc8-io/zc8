// DJI WPML route files (DECISIONS.md D54): a KMZ = zip of wpmz/template.kml (the editable template)
// and wpmz/waylines.wpml (what the aircraft executes), as in DJI's WPML reference samples. Heights
// are relative to the takeoff point (heightMode / executeHeightMode relativeToStartPoint); actions:
// takePhoto, startRecord, stopRecord, hover, gimbalRotate (pitch). Aircraft and payload codes are
// the org's learned ones (learnCodes) -- never guessed: DJI doesn't publish them for every model.
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { Waypoint } from "../db/drones/schema";

export type Codes = { droneEnum: number; droneSubEnum: number | null; payloadEnum: number | null; payloadPosition: number };
export type RouteSpec = { name: string; heightM: number; speedMs: number; finish: "goHome" | "autoLand" | "noAction"; waypoints: Waypoint[] };

const esc = (s: string) => s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);
const n = (v: number, d = 7) => Number(v.toFixed(d)).toString();

function missionConfig(r: RouteSpec, c: Codes) {
  return `  <wpml:missionConfig>
    <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>
    <wpml:finishAction>${r.finish}</wpml:finishAction>
    <wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost>
    <wpml:executeRCLostAction>goBack</wpml:executeRCLostAction>
    <wpml:takeOffSecurityHeight>${n(Math.max(20, Math.min(r.heightM, 120)), 1)}</wpml:takeOffSecurityHeight>
    <wpml:globalTransitionalSpeed>${n(r.speedMs, 1)}</wpml:globalTransitionalSpeed>
    <wpml:droneInfo>
      <wpml:droneEnumValue>${c.droneEnum}</wpml:droneEnumValue>${c.droneSubEnum != null ? `\n      <wpml:droneSubEnumValue>${c.droneSubEnum}</wpml:droneSubEnumValue>` : ""}
    </wpml:droneInfo>${
      c.payloadEnum != null
        ? `
    <wpml:payloadInfo>
      <wpml:payloadEnumValue>${c.payloadEnum}</wpml:payloadEnumValue>
      <wpml:payloadPositionIndex>${c.payloadPosition}</wpml:payloadPositionIndex>
    </wpml:payloadInfo>`
        : ""
    }
  </wpml:missionConfig>`;
}

function actionGroup(index: number, wp: Waypoint, payloadPosition: number) {
  const acts = wp.actions ?? [];
  if (!acts.length) return "";
  const body = acts
    .map((a, i) => {
      const head = `          <wpml:actionId>${i}</wpml:actionId>`;
      switch (a.type) {
        case "photo":
          return `${head}\n          <wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>\n          <wpml:actionActuatorFuncParam>\n            <wpml:payloadPositionIndex>${payloadPosition}</wpml:payloadPositionIndex>\n          </wpml:actionActuatorFuncParam>`;
        case "video_start":
          return `${head}\n          <wpml:actionActuatorFunc>startRecord</wpml:actionActuatorFunc>\n          <wpml:actionActuatorFuncParam>\n            <wpml:payloadPositionIndex>${payloadPosition}</wpml:payloadPositionIndex>\n          </wpml:actionActuatorFuncParam>`;
        case "video_stop":
          return `${head}\n          <wpml:actionActuatorFunc>stopRecord</wpml:actionActuatorFunc>\n          <wpml:actionActuatorFuncParam>\n            <wpml:payloadPositionIndex>${payloadPosition}</wpml:payloadPositionIndex>\n          </wpml:actionActuatorFuncParam>`;
        case "hover":
          return `${head}\n          <wpml:actionActuatorFunc>hover</wpml:actionActuatorFunc>\n          <wpml:actionActuatorFuncParam>\n            <wpml:hoverTime>${n(Math.max(1, a.seconds ?? 5), 1)}</wpml:hoverTime>\n          </wpml:actionActuatorFuncParam>`;
        case "gimbal":
          return `${head}\n          <wpml:actionActuatorFunc>gimbalRotate</wpml:actionActuatorFunc>\n          <wpml:actionActuatorFuncParam>\n            <wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>\n            <wpml:gimbalPitchRotateEnable>1</wpml:gimbalPitchRotateEnable>\n            <wpml:gimbalPitchRotateAngle>${n(Math.max(-90, Math.min(30, a.pitch ?? -90)), 1)}</wpml:gimbalPitchRotateAngle>\n            <wpml:gimbalRollRotateEnable>0</wpml:gimbalRollRotateEnable>\n            <wpml:gimbalRollRotateAngle>0</wpml:gimbalRollRotateAngle>\n            <wpml:gimbalYawRotateEnable>0</wpml:gimbalYawRotateEnable>\n            <wpml:gimbalYawRotateAngle>0</wpml:gimbalYawRotateAngle>\n            <wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable>\n            <wpml:gimbalRotateTime>0</wpml:gimbalRotateTime>\n            <wpml:payloadPositionIndex>${payloadPosition}</wpml:payloadPositionIndex>\n          </wpml:actionActuatorFuncParam>`;
      }
    })
    .map((a) => `        <wpml:action>\n${a}\n        </wpml:action>`)
    .join("\n");
  return `
      <wpml:actionGroup>
        <wpml:actionGroupId>${index}</wpml:actionGroupId>
        <wpml:actionGroupStartIndex>${index}</wpml:actionGroupStartIndex>
        <wpml:actionGroupEndIndex>${index}</wpml:actionGroupEndIndex>
        <wpml:actionGroupMode>sequence</wpml:actionGroupMode>
        <wpml:actionTrigger>
          <wpml:actionTriggerType>reachPoint</wpml:actionTriggerType>
        </wpml:actionTrigger>
${body}
      </wpml:actionGroup>`;
}

export function templateKml(r: RouteSpec, c: Codes, author: string, now = Date.now()) {
  const placemarks = r.waypoints
    .map((wp, i) => {
      return `    <Placemark>
      <Point>
        <coordinates>${n(wp.lng)},${n(wp.lat)}</coordinates>
      </Point>
      <wpml:index>${i}</wpml:index>
      <wpml:height>${n(wp.height ?? r.heightM, 1)}</wpml:height>
      <wpml:useGlobalHeight>${wp.height != null ? 0 : 1}</wpml:useGlobalHeight>${wp.speed != null ? `\n      <wpml:waypointSpeed>${n(wp.speed, 1)}</wpml:waypointSpeed>` : ""}
      <wpml:useGlobalSpeed>${wp.speed != null ? 0 : 1}</wpml:useGlobalSpeed>
      <wpml:useGlobalHeadingParam>1</wpml:useGlobalHeadingParam>
      <wpml:useGlobalTurnParam>1</wpml:useGlobalTurnParam>${actionGroup(i, wp, c.payloadPosition)}
    </Placemark>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.2">
<Document>
  <wpml:author>${esc(author)}</wpml:author>
  <wpml:createTime>${now}</wpml:createTime>
  <wpml:updateTime>${now}</wpml:updateTime>
${missionConfig(r, c)}
  <Folder>
    <wpml:templateType>waypoint</wpml:templateType>
    <wpml:templateId>0</wpml:templateId>
    <wpml:waylineCoordinateSysParam>
      <wpml:coordinateMode>WGS84</wpml:coordinateMode>
      <wpml:heightMode>relativeToStartPoint</wpml:heightMode>
    </wpml:waylineCoordinateSysParam>
    <wpml:autoFlightSpeed>${n(r.speedMs, 1)}</wpml:autoFlightSpeed>
    <wpml:globalHeight>${n(r.heightM, 1)}</wpml:globalHeight>
    <wpml:gimbalPitchMode>usePointSetting</wpml:gimbalPitchMode>
    <wpml:globalWaypointHeadingParam>
      <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>
    </wpml:globalWaypointHeadingParam>
    <wpml:globalWaypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:globalWaypointTurnMode>
    <wpml:globalUseStraightLine>1</wpml:globalUseStraightLine>
${placemarks}
  </Folder>
</Document>
</kml>
`;
}

export function waylinesWpml(r: RouteSpec, c: Codes) {
  const placemarks = r.waypoints
    .map(
      (wp, i) => `      <Placemark>
        <Point>
          <coordinates>${n(wp.lng)},${n(wp.lat)}</coordinates>
        </Point>
        <wpml:index>${i}</wpml:index>
        <wpml:executeHeight>${n(wp.height ?? r.heightM, 1)}</wpml:executeHeight>
        <wpml:waypointSpeed>${n(wp.speed ?? r.speedMs, 1)}</wpml:waypointSpeed>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>
        </wpml:waypointHeadingParam>
        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>0</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>${actionGroup(i, wp, c.payloadPosition).replaceAll("\n      ", "\n        ")}
      </Placemark>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.2">
  <Document>
${missionConfig(r, c).replaceAll("\n  ", "\n    ").replace(/^ {2}/, "    ")}
    <Folder>
      <wpml:templateId>0</wpml:templateId>
      <wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>
      <wpml:waylineId>0</wpml:waylineId>
      <wpml:autoFlightSpeed>${n(r.speedMs, 1)}</wpml:autoFlightSpeed>
${placemarks}
    </Folder>
  </Document>
</kml>
`;
}

export function kmz(r: RouteSpec, c: Codes, author: string): Uint8Array {
  return zipSync({ "wpmz/template.kml": strToU8(templateKml(r, c, author)), "wpmz/waylines.wpml": strToU8(waylinesWpml(r, c)) }, { level: 6 });
}

const tag = (xml: string, name: string) => {
  const m = new RegExp(`<wpml:${name}>\\s*(-?\\d+)\\s*</wpml:${name}>`).exec(xml);
  return m ? Number(m[1]) : null;
};

// The aircraft/payload codes of a route made on the controller (DJI Pilot 2 export).
export function learnCodes(file: Uint8Array): Codes {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(file);
  } catch {
    throw new Error("not a KMZ (zip) file");
  }
  const name = Object.keys(files).find((k) => /(^|\/)template\.kml$/.test(k)) ?? Object.keys(files).find((k) => /(^|\/)waylines\.wpml$/.test(k));
  if (!name) throw new Error("no wpmz/template.kml or wpmz/waylines.wpml in the KMZ");
  const xml = strFromU8(files[name]!);
  const droneEnum = tag(xml, "droneEnumValue");
  if (droneEnum === null) throw new Error("the route has no droneEnumValue");
  return { droneEnum, droneSubEnum: tag(xml, "droneSubEnumValue"), payloadEnum: tag(xml, "payloadEnumValue"), payloadPosition: tag(xml, "payloadPositionIndex") ?? 0 };
}

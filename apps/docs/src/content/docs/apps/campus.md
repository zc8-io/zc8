---
title: Campus operations
description: Energy & Water, Smart Buildings, Facilities, Inventory, Safety and xEV Charging as they work today.
---

## Energy & Water

A workspace with two apps.

**Energy Center** (`/{org}/energy`) reads the electrical meters: devices sending a kWh counter
(`energy_a_plus`) or total active power.

| What it shows | How it's computed |
| --- | --- |
| **Consumption** | Per local day, from counter increases (resets ignored). |
| **Demand** | Power averaged per **15 minutes** and summed across meters (the utility's billing window); month peak. |
| **By sector** | Each meter's top-level place. |
| **Power quality** | Latest voltages, currents, power factor and frequency. |
| **Cost** | kWh × tariff, projected to month end; 6 months of history. |

**Water Center** (`/{org}/water`):
- **hydrometers:** pulse counters, converted to m³ with each meter's liters per pulse;
- **tanks:** level in %, volume and low/high status once capacity is set;
- daily consumption against last month, consumption by building, flow over the last hour, a tank wall with 24 h trends.

How they work:
- **Fast loading:** both centers load in parts:
  - the live part;
  - closed days, from daily rollups stored in PostgreSQL and cached in the browser;
  - months.
- **Charts tab:** one chart per place or measurement point.
- **Measurement points (D94):** a meter is installed at a point ("Water inlet – Bloco A"), so swapping the meter keeps the point's history and totals.
- **Teams:** `?team=` shows a team's slice.
- **Who does what:** operators create alerts and reports; managers change settings (tariff, liters per pulse).

## Smart Buildings

`/{org}/buildings` (Smart Buildings workspace, with Facilities).

- **Places (D93):** Smart Buildings is where the organization's **place tree** is made, and only here, by its managers: **sites** (a campus), **buildings**, **floors**, **rooms**, **zones** and **outdoor areas** (a soccer field, a crop field, a parking lot). Inventory, Irrigation and the other apps pick from this tree. A room's sensors, a floor's meter and a hallway's motion sensor are installed there (or at a measurement point inside it, shown with the point's name), and values roll up from rooms to floors to buildings.
- **Spaces (D94):** a space is a place people use -- a room, a zone or an outdoor area. It has a use (classroom, lab... sports field, parking, garden, crop field), a capacity and booking: a soccer field is booked like a room.
- **Outlines (D94):** sites, buildings and outdoor areas can have their outline drawn on the satellite map (click the corners); the Sensor map draws them.
- **Places tab:** floor plans (uploaded images) with each room drawn on them, colored by the chosen metric: temperature, CO₂, humidity, occupancy, energy.
- **Schedule tab:** bookings of rooms and outdoor spaces.
- **Find software tab:** which lab PCs have a program installed and whether they are in use. The PCs report through `pc-agent` with a `zpc1_` token.
- **Who opens it:**
  - installed for the **whole organization** (students and staff, no team needed);
  - **manager teams** (their grants) run places, plans, devices, computers and the schedule, optionally for some buildings only.

## Facilities

`/{org}/facilities`:
1. **Anyone reports** a problem with few fields: category, one line, where (map point, asset or words), urgency, photos.
2. The **facilities team triages** it: category, priority with response and resolution deadlines, duplicates, rejection.
3. It dispatches **work orders** to technicians: instructions, schedule, holds, close-out.
4. The person who reported it **follows** the request until it's closed.

Requests show as pins on the Sensor map. Tabs: Requests, Work orders, Settings (categories, deadlines).
Roles: viewers report, operators are technicians, managers run the team.

## Inventory

`/{org}/inventory` (was "Warehouse" until D81). The organization's **property
register**: one record (an **item**) per physical object the organization owns, with its **inventory number**. It is not a
stock of consumables (no quantities); a storeroom is just one of its locations.

- **Items:**
  - **inventory number:** either from the organization's own property register (the number on its printed barcode label, typed or scanned, never invented by zc8) or zc8's own sequence (prefix + number), chosen in Settings;
  - maker serial, RFID EPC;
  - status: in stock, in use, installed, maintenance, lost, retired;
  - who holds it and until when;
  - the **device** or **equipment** it *is*, and where that is installed.
- **Equipment and storage (D93, D94):** the **Equipment** tab registers equipment -- a thing the organization owns that doesn't send data itself: a mechanical hydrometer, an electrical panel, a water tank, a pump, a vehicle -- with its item, where it stands (a place, a measurement point, or other equipment) and whether it moves (a vehicle's location comes from its tracker's GPS); **Move** keeps where it has stood. The **Storage** tab holds cabinets, shelves and bins, each inside a place of Smart Buildings; Inventory doesn't create sites, buildings or rooms.
- **One way in (D88):** a device is registered once, from the catalog's models only: in Devices, or here with **Receive device** (the same form). Inventory doesn't create devices as plain items; a device's item shows its maker, model, serial and category from Devices, read-only. Virtual devices (computed, no hardware) have no item.
- **Every device is also an item here (D86):** registering a device creates its item. With zc8's numbering it gets the next number. With the organization's own numbering it shows "to be labeled" until the label is scanned. An item received and labeled before its device was registered becomes that device when its number is given to the device (Devices: edit the device, type or scan the number).
- **One box, one record (D94):** a box that sends data is a **device**; one that doesn't is **equipment**; each has exactly one **item**. A LoRaWAN hydrometer is a device only (its catalog model says it's a hydrometer); a pulse counter on a mechanical hydrometer is a device on equipment. **Places** (Smart Buildings) and **measurement points** (what is measured, and where) are not things you own: they have no item.
- **Installation history (D86):** *Install*, *Move here* and *Remove (back to stock)* record when, who and why, from the device (Devices: edit), from its item (Inventory: Install / Return), or wherever else a device is installed. A device shows where it has been; a place, point or equipment (Devices › Places & equipment › "Devices over time") shows what measured it and when. When installing a meter you can create its measurement point on the spot. Readings keep where they were taken: moving a sensor doesn't move its old data.
- **One source of truth for "where":** a device's item is installed where the device is installed. Moving the device moves the item (status *installed* / *in stock*). Deleting a device keeps its item, unlinked, back in stock.
- **Scanning:** a USB/Bluetooth barcode reader (it types the number) or the phone camera (QR, Code 128, Code 39, EAN-13, Data Matrix) finds the item.
- **Storage:** cabinets, shelves and bins, each inside a place.
- **History:** every move is recorded.
- **zc8's labels:** QR codes open `/w/{id}`, the item, for whoever may see it.
- **Teams:** each team keeps its own items (`?team=`); team leads edit their team's.

## Safety

`/{org}/safety`. The safety committee (CIPA in Brazil) and the campus's safety numbers:
- **Workplace incidents** (work) and **public incidents** (visitors): the month-by-month cross of incidents by severity, KPIs, categories.
- **Monthly reports** per system.
- **Lobby panels** (`/{org}/safety/panel/work` and `/panel/public`, D76): full-screen panels for the reception TVs. From the panel page:
  - **Public link:** shown once, revocable, opens at `/s/{token}`;
  - **Show on a kiosk:** adds the panel to a Kiosk playlist.
- **Privacy:** nothing in Safety is public by itself anymore. A kiosk player may read only the panels its screens show.

## xEV Charging

`/{org}/ev`. The organization's EV chargers, run by zc8's own **OCPP** server (`services/input/ocpp`, OCPP 1.6J
and 2.0.1):

| Tab | Who | What |
| --- | --- | --- |
| **Charge** | Every member | Start and stop **their own** charging. |
| **My charging** | Every member | Energy and cost per session. |
| **Statement** | Every member | The monthly statement. |
| **Manage** | Managers | Chargers (each gets its own OCPP password), prices, RFID cards, the statement of everyone. |

**Smart charging:** zc8 can cap the chargers' current (charging limits). Meter readings become normal
readings (provider `ocpp`).

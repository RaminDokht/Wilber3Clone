#!/usr/bin/env python3
"""
Persistent ObsPy background worker for Wilber3Clone.jl.
Exposes a local ThreadingHTTPServer for FDSN station queries,
waveform retrieval with min-max envelope decimation, and TauP phase arrivals.
"""

import argparse
import fnmatch
import json
import math
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from obspy import Stream, UTCDateTime
from obspy.clients.fdsn import Client, RoutingClient
from obspy.clients.fdsn.header import FDSNNoDataException
from obspy.geodetics import gps2dist_azimuth, locations2degrees
from obspy.taup import TauPyModel

TAUP_MODEL = TauPyModel(model="iasp91")

PHASE_COLORS = {
    "P": "#e01b24",
    "PP": "#ff7800",
    "S": "#1c71d8",
    "SS": "#00a5d9",
    "PKP": "#e01b24",
    "PKIKP": "#c01c28",
    "SKS": "#1c71d8",
}


def get_fdsn_client(datacenter: str):
    dc = (datacenter or "IRIS").strip()
    if dc.lower() == "iris-federator":
        return RoutingClient("iris-federator")
    return Client(dc)


def split_patterns(raw: str, default: str = "*") -> list[str]:
    if not raw or not raw.strip():
        return [default]
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    return parts if parts else [default]


def matches_any_wildcard(value: str, patterns: list[str]) -> bool:
    val = (value or "").upper()
    for pat in patterns:
        if fnmatch.fnmatchcase(val, pat.upper()):
            return True
    return False


def normalize_azimuth(az_deg: float) -> float:
    az = az_deg % 360.0
    if az > 180.0:
        az -= 360.0
    return az


def format_offset(seconds: float) -> str:
    sign = "+" if seconds >= 0 else "-"
    total = int(round(abs(seconds)))
    mins, secs = divmod(total, 60)
    hours, mins = divmod(mins, 60)
    if hours > 0:
        return f"{sign}{hours}h {mins}m {secs}s"
    if mins > 0:
        return f"{sign}{mins}m {secs}s"
    return f"{sign}{secs}s"


def decimate_minmax(data: np.ndarray, dt: float, max_points: int = 2400):
    """
    Min-max envelope decimation preserving peaks and troughs for seismic waveforms.
    Returns (decimated_list, effective_dt).
    """
    n = len(data)
    if n <= max_points or max_points < 4:
        return [float(x) for x in data], float(dt)

    n_bins = max_points // 2
    bin_size = n / n_bins
    out = []
    for i in range(n_bins):
        i0 = int(math.floor(i * bin_size))
        i1 = int(math.floor((i + 1) * bin_size))
        if i1 <= i0:
            i1 = min(i0 + 1, n)
        chunk = data[i0:i1]
        vmin = float(np.min(chunk))
        vmax = float(np.max(chunk))
        idx_min = int(np.argmin(chunk))
        idx_max = int(np.argmax(chunk))
        if idx_min <= idx_max:
            out.append(vmin)
            out.append(vmax)
        else:
            out.append(vmax)
            out.append(vmin)
    eff_dt = float(dt) * (n / len(out))
    return out, eff_dt


def compute_phase_arrivals(ev_lat: float, ev_lon: float, ev_depth_km: float, sta_lat: float, sta_lon: float, origin: UTCDateTime):
    dist_deg = float(locations2degrees(ev_lat, ev_lon, sta_lat, sta_lon))
    depth = max(0.0, float(ev_depth_km))
    primary_phases = ["P", "PP", "S", "SS"]
    fallback_phases = ["PKP", "PKIKP", "SKS"]

    arrivals = TAUP_MODEL.get_travel_times(
        source_depth_in_km=depth,
        distance_in_degree=dist_deg,
        phase_list=primary_phases + fallback_phases,
    )

    first_by_name = {}
    for arr in arrivals:
        if arr.name not in first_by_name:
            first_by_name[arr.name] = arr

    selected = []
    for pname in primary_phases:
        if pname in first_by_name:
            selected.append(first_by_name[pname])
        elif pname == "P":
            for fb in ("PKP", "PKIKP"):
                if fb in first_by_name:
                    selected.append(first_by_name[fb])
                    break
        elif pname == "S" and "SKS" in first_by_name:
            selected.append(first_by_name["SKS"])

    out = []
    for arr in selected:
        t_arr = origin + float(arr.time)
        out.append({
            "phase": arr.name,
            "offset_sec": round(float(arr.time), 2),
            "offset_label": format_offset(float(arr.time)),
            "utc": t_arr.strftime("%Y-%m-%d %H:%M:%S"),
            "epoch": float(t_arr.timestamp),
            "color": PHASE_COLORS.get(arr.name, "#555555"),
        })
    return dist_deg, out


def handle_stations(payload: dict) -> dict:
    ev_lat = float(payload["latitude"])
    ev_lon = float(payload["longitude"])
    origin = UTCDateTime(payload["origin_time"])
    t_before = float(payload.get("time_before_sec", 60.0))
    t_after = float(payload.get("time_after_sec", 600.0))
    starttime = origin - t_before
    endtime = origin + t_after

    net_patterns = split_patterns(payload.get("networks", "*"), "*")
    sta_patterns = split_patterns(payload.get("stations", "*"), "*")
    cha_patterns = split_patterns(payload.get("channels", "*"), "*")

    net_query = ",".join(net_patterns)
    sta_query = ",".join(sta_patterns)
    cha_query = ",".join(cha_patterns)

    dist_min = float(payload.get("dist_min", 0.0))
    dist_max = float(payload.get("dist_max", 180.0))
    az_min = float(payload.get("az_min", -180.0))
    az_max = float(payload.get("az_max", 180.0))
    az_invert = bool(payload.get("az_invert", False))
    datacenter = payload.get("datacenter", "IRIS")
    max_stations = int(payload.get("max_stations", 5000))

    client = get_fdsn_client(datacenter)

    inv = None
    level_used = "channel"
    try:
        inv = client.get_stations(
            network=net_query,
            station=sta_query,
            channel=cha_query,
            starttime=starttime,
            endtime=endtime,
            latitude=ev_lat,
            longitude=ev_lon,
            minradius=dist_min,
            maxradius=dist_max,
            level="channel",
        )
    except FDSNNoDataException:
        return {"stations": [], "total_count": 0, "returned_count": 0, "datacenter": datacenter}
    except Exception as exc:
        # Fallback to station level if channel-level query exceeds FDSN payload/timeout limits
        msg = str(exc).lower()
        if "no data" in msg or "404" in msg or "204" in msg:
            return {"stations": [], "total_count": 0, "returned_count": 0, "datacenter": datacenter}
        level_used = "station"
        try:
            inv = client.get_stations(
                network=net_query,
                station=sta_query,
                channel=cha_query,
                starttime=starttime,
                endtime=endtime,
                latitude=ev_lat,
                longitude=ev_lon,
                minradius=dist_min,
                maxradius=dist_max,
                level="station",
            )
        except FDSNNoDataException:
            return {"stations": [], "total_count": 0, "returned_count": 0, "datacenter": datacenter}

    check_net_locally = not any(p.startswith("_") for p in net_patterns)
    station_map = {}

    for net in inv:
        if check_net_locally and not matches_any_wildcard(net.code, net_patterns):
            continue

        for sta in net:
            if not matches_any_wildcard(sta.code, sta_patterns):
                continue

            dist_m, az_raw, _ = gps2dist_azimuth(ev_lat, ev_lon, sta.latitude, sta.longitude)
            dist_deg = float(locations2degrees(ev_lat, ev_lon, sta.latitude, sta.longitude))
            az_deg = normalize_azimuth(float(az_raw))

            if dist_deg < dist_min - 1e-6 or dist_deg > dist_max + 1e-6:
                continue

            in_az = (az_min <= az_deg <= az_max)
            if az_invert:
                if in_az:
                    continue
            else:
                if not in_az:
                    continue

            matching_channels = set()
            loc_info = {}
            if level_used == "channel" and sta.channels:
                for cha in sta.channels:
                    if matches_any_wildcard(cha.code, cha_patterns):
                        matching_channels.add(cha.code)
                        loc = cha.location_code if cha.location_code else "--"
                        sensor_desc = ""
                        if cha.sensor and getattr(cha.sensor, "description", None):
                            sensor_desc = cha.sensor.description
                        elif cha.sensor and getattr(cha.sensor, "type", None):
                            sensor_desc = cha.sensor.type
                        if loc not in loc_info:
                            loc_info[loc] = {"location": loc, "sensor": sensor_desc, "channels": set()}
                        loc_info[loc]["channels"].add(cha.code)
                if not matching_channels:
                    continue

            key = f"{net.code}.{sta.code}"
            site_name = sta.site.name if (sta.site and sta.site.name) else key

            if key not in station_map:
                locations_list = []
                for loc_key in sorted(loc_info.keys()):
                    entry = loc_info[loc_key]
                    locations_list.append({
                        "location": entry["location"],
                        "sensor": entry["sensor"],
                        "channels": sorted(entry["channels"]),
                    })
                station_map[key] = {
                    "id": key,
                    "network": net.code,
                    "station": sta.code,
                    "latitude": round(float(sta.latitude), 4),
                    "longitude": round(float(sta.longitude), 4),
                    "elevation": round(float(sta.elevation), 1) if sta.elevation is not None else 0.0,
                    "distance_deg": round(dist_deg, 2),
                    "distance_km": round(float(dist_m) / 1000.0, 1),
                    "azimuth_deg": round(az_deg, 2),
                    "station_name": site_name,
                    "datacenter": datacenter,
                    "channels": sorted(matching_channels),
                    "locations": locations_list,
                }
            else:
                existing = station_map[key]
                merged_ch = set(existing["channels"]) | matching_channels
                existing["channels"] = sorted(merged_ch)

    results = sorted(station_map.values(), key=lambda s: (s["distance_deg"], s["network"], s["station"]))
    total_count = len(results)
    if max_stations > 0 and total_count > max_stations:
        results = results[:max_stations]

    return {
        "stations": results,
        "total_count": total_count,
        "returned_count": len(results),
        "datacenter": datacenter,
        "window_start": starttime.strftime("%Y-%m-%d %H:%M:%S UTC"),
        "window_end": endtime.strftime("%Y-%m-%d %H:%M:%S UTC"),
    }


def handle_waveforms(payload: dict) -> dict:
    datacenter = payload.get("datacenter", "IRIS")
    net = payload["network"].strip()
    sta = payload["station"].strip()
    sta_lat = float(payload["latitude"])
    sta_lon = float(payload["longitude"])
    ev_lat = float(payload["ev_latitude"])
    ev_lon = float(payload["ev_longitude"])
    ev_depth_km = float(payload.get("ev_depth_km", 10.0))

    origin = UTCDateTime(payload["origin_time"])
    t_before = float(payload.get("time_before_sec", 60.0))
    t_after = float(payload.get("time_after_sec", 600.0))
    start_ref = (payload.get("start_ref") or "origin").strip()
    end_ref = (payload.get("end_ref") or "origin").strip()

    cha_patterns = split_patterns(payload.get("channels", "*"), "*")
    cha_query = ",".join(cha_patterns)
    requested_loc = (payload.get("location") or "*").strip()
    loc_query = "" if requested_loc == "--" else requested_loc

    dist_deg, phases = compute_phase_arrivals(ev_lat, ev_lon, ev_depth_km, sta_lat, sta_lon, origin)

    def resolve_ref_time(ref_name: str) -> UTCDateTime:
        if ref_name == "origin":
            return origin
        candidates = ["P", "PKP", "PKIKP"] if ref_name == "P" else ["S", "SKS"] if ref_name == "S" else [ref_name]
        for cand in candidates:
            for p in phases:
                if p["phase"] == cand:
                    return origin + float(p["offset_sec"])
        return origin

    starttime = resolve_ref_time(start_ref) - t_before
    endtime = resolve_ref_time(end_ref) + t_after
    if endtime <= starttime:
        raise ValueError("Invalid Time Range: end time must be after start time.")

    client = get_fdsn_client(datacenter)

    # 1. Discover available locations & matching channels from station metadata
    locations_meta = {}
    try:
        inv = client.get_stations(
            network=net,
            station=sta,
            channel=cha_query,
            starttime=starttime,
            endtime=endtime,
            level="channel",
        )
        for n_obj in inv:
            for s_obj in n_obj:
                for c_obj in s_obj.channels:
                    if not matches_any_wildcard(c_obj.code, cha_patterns):
                        continue
                    loc_code = c_obj.location_code if c_obj.location_code else "--"
                    sensor_desc = ""
                    if c_obj.sensor and getattr(c_obj.sensor, "description", None):
                        sensor_desc = c_obj.sensor.description
                    elif c_obj.sensor and getattr(c_obj.sensor, "type", None):
                        sensor_desc = c_obj.sensor.type
                    if loc_code not in locations_meta:
                        locations_meta[loc_code] = {
                            "location": loc_code,
                            "sensor": sensor_desc,
                            "channels": set(),
                        }
                    locations_meta[loc_code]["channels"].add(c_obj.code)
    except Exception:
        pass

    instruments = []
    for loc_key in sorted(locations_meta.keys()):
        entry = locations_meta[loc_key]
        instruments.append({
            "location": entry["location"],
            "sensor": entry["sensor"],
            "channels": sorted(entry["channels"]),
        })

    # 2. Fetch waveforms
    st = Stream()
    wf_error = None
    try:
        st = client.get_waveforms(
            network=net,
            station=sta,
            location=loc_query if loc_query else "*",
            channel=cha_query,
            starttime=starttime,
            endtime=endtime,
        )
    except FDSNNoDataException:
        st = Stream()
    except Exception as exc:
        msg = str(exc)
        if "no data" in msg.lower() or "204" in msg or "404" in msg:
            st = Stream()
        else:
            wf_error = msg

    # 3. Determine target (channel, location) pairs, sorted strictly alphabetically by channel
    target_pairs = set()
    if instruments:
        for inst in instruments:
            loc = inst["location"]
            if requested_loc != "*" and loc != requested_loc:
                continue
            for ch in inst["channels"]:
                target_pairs.add((ch, loc))
    for tr in st:
        loc = tr.stats.location if tr.stats.location else "--"
        if requested_loc != "*" and loc != requested_loc:
            continue
        if matches_any_wildcard(tr.stats.channel, cha_patterns):
            target_pairs.add((tr.stats.channel, loc))

    sorted_pairs = sorted(target_pairs, key=lambda pair: (pair[0], pair[1]))

    # If still empty (no metadata and no traces), show a placeholder entry
    if not sorted_pairs:
        sorted_pairs = [(cha_query, requested_loc if requested_loc != "*" else "--")]

    channels_out = []
    for ch_code, loc_code in sorted_pairs:
        obspy_loc = "" if loc_code == "--" else loc_code
        sub = st.select(channel=ch_code, location=obspy_loc)
        if len(sub) == 0:
            channels_out.append({
                "channel": ch_code,
                "location": loc_code,
                "has_data": False,
                "error": "Error: No data" if not wf_error else f"Error: {wf_error}",
                "segments": [],
            })
            continue

        sub.sort(keys=["starttime"])
        segments = []
        global_min = None
        global_max = None
        sample_rate = float(sub[0].stats.sampling_rate)

        max_pts_per_seg = max(400, 2400 // max(1, len(sub)))
        for tr in sub:
            arr = np.asarray(tr.data, dtype=np.float64)
            if len(arr) == 0:
                continue
            smin = float(np.min(arr))
            smax = float(np.max(arr))
            global_min = smin if global_min is None else min(global_min, smin)
            global_max = smax if global_max is None else max(global_max, smax)
            dt = float(tr.stats.delta)
            vals, eff_dt = decimate_minmax(arr, dt, max_points=max_pts_per_seg)
            segments.append({
                "start_epoch": float(tr.stats.starttime.timestamp),
                "dt": eff_dt,
                "npts": len(vals),
                "values": vals,
            })

        if not segments:
            channels_out.append({
                "channel": ch_code,
                "location": loc_code,
                "has_data": False,
                "error": "Error: No data",
                "segments": [],
            })
        else:
            channels_out.append({
                "channel": ch_code,
                "location": loc_code,
                "has_data": True,
                "error": None,
                "sample_rate": sample_rate,
                "min_val": global_min,
                "max_val": global_max,
                "segments": segments,
            })

    return {
        "network": net,
        "station": sta,
        "datacenter": datacenter,
        "distance_deg": round(dist_deg, 2),
        "origin_epoch": float(origin.timestamp),
        "window_start_epoch": float(starttime.timestamp),
        "window_end_epoch": float(endtime.timestamp),
        "window_start_utc": starttime.strftime("%Y-%m-%d %H:%M:%S"),
        "window_end_utc": endtime.strftime("%Y-%m-%d %H:%M:%S"),
        "instruments": instruments,
        "phases": phases,
        "channels": channels_out,
    }


class WorkerHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Suppress default stderr HTTP access logs to keep Julia console clean
        return

    def _send_json(self, code: int, data: dict):
        body = json.dumps(data).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            import obspy
            self._send_json(200, {"status": "ok", "obspy": obspy.__version__})
        else:
            self._send_json(404, {"error": "Not found"})

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            payload = json.loads(raw.decode("utf-8")) if raw else {}

            if self.path == "/stations":
                result = handle_stations(payload)
                self._send_json(200, result)
            elif self.path == "/waveforms":
                result = handle_waveforms(payload)
                self._send_json(200, result)
            else:
                self._send_json(404, {"error": "Unknown endpoint"})
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            self._send_json(500, {"error": str(exc)})


def main():
    parser = argparse.ArgumentParser(description="Wilber3Clone ObsPy Worker")
    parser.add_argument("--port", type=int, default=0, help="Port to bind (0 for auto)")
    args = parser.parse_args()

    server = ThreadingHTTPServer(("127.0.0.1", args.port), WorkerHandler)
    server.daemon_threads = True
    actual_port = server.server_address[1]
    print(f"READY {actual_port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

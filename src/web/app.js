(() => {
  "use strict";

  const state = {
    stations: [],
    sortKey: "distance_deg",
    sortAsc: true,
    activeStation: null,
    lastQuery: null,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  // Map setup
  const map = L.map("map", {
    center: [40, -141.1937],
    zoom: 2,
    worldCopyJump: true,
  });

  const streetLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
    {
      attribution: "Tiles &copy; Esri",
      maxZoom: 18,
    }
  );
  const satLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      attribution: "Tiles &copy; Esri",
      maxZoom: 18,
    }
  );
  streetLayer.addTo(map);
  L.control.scale({ imperial: false, metric: true }).addTo(map);

  const ringLayer = L.layerGroup().addTo(map);
  const stationLayer = L.layerGroup().addTo(map);
  let epicenterMarker = null;

  $("btnMapStreet").addEventListener("click", () => {
    map.removeLayer(satLayer);
    streetLayer.addTo(map);
    $("btnMapStreet").classList.add("active");
    $("btnMapSat").classList.remove("active");
  });

  $("btnMapSat").addEventListener("click", () => {
    map.removeLayer(streetLayer);
    satLayer.addTo(map);
    $("btnMapSat").classList.add("active");
    $("btnMapStreet").classList.remove("active");
  });

  $("btnLegend").addEventListener("click", (e) => {
    e.stopPropagation();
    $("legendPopover").classList.toggle("hidden");
  });
  document.addEventListener("click", () => $("legendPopover").classList.add("hidden"));
  $("legendPopover").addEventListener("click", (e) => e.stopPropagation());

  // Health check
  async function checkHealth() {
    try {
      const resp = await fetch("/api/health");
      const data = await resp.json();
      if (resp.ok && data.status === "ok") {
        $("obspyStatus").textContent = `ObsPy ${data.worker.obspy} Ready`;
        $("obspyStatus").className = "status-pill ok";
      } else {
        throw new Error(data.error || "Worker unavailable");
      }
    } catch (err) {
      $("obspyStatus").textContent = "ObsPy Offline";
      $("obspyStatus").className = "status-pill err";
    }
  }
  checkHealth();

  // Headline sync
  function updateHeadline() {
    const t = $("evTime").value.trim().slice(0, 10);
    const m = $("evMag").value.trim();
    const d = $("evDesc").value.trim();
    const text = [t, m, d].filter(Boolean).join(" ");
    $("eventHeadline").textContent = text || "Enter event location and origin time below";
  }
  ["evTime", "evMag", "evDesc"].forEach((id) => $(id).addEventListener("input", updateHeadline));

  // Dual-handle slider wiring
  function setupDualSlider(minNumId, maxNumId, minRangeId, maxRangeId, fillId, domainMin, domainMax) {
    const minNum = $(minNumId);
    const maxNum = $(maxNumId);
    const minRange = $(minRangeId);
    const maxRange = $(maxRangeId);
    const fill = $(fillId);

    function sync(fromRange) {
      let lo = Number(fromRange ? minRange.value : minNum.value);
      let hi = Number(fromRange ? maxRange.value : maxNum.value);
      if (Number.isNaN(lo)) lo = domainMin;
      if (Number.isNaN(hi)) hi = domainMax;
      lo = Math.max(domainMin, Math.min(domainMax, lo));
      hi = Math.max(domainMin, Math.min(domainMax, hi));
      if (lo > hi) {
        if (fromRange) hi = lo;
        else lo = hi;
      }
      minNum.value = lo;
      maxNum.value = hi;
      minRange.value = lo;
      maxRange.value = hi;

      const span = domainMax - domainMin;
      const leftPct = ((lo - domainMin) / span) * 100;
      const rightPct = ((hi - domainMin) / span) * 100;
      fill.style.left = `${leftPct}%`;
      fill.style.width = `${Math.max(0, rightPct - leftPct)}%`;
    }

    minRange.addEventListener("input", () => sync(true));
    maxRange.addEventListener("input", () => sync(true));
    minNum.addEventListener("change", () => sync(false));
    maxNum.addEventListener("change", () => sync(false));
    sync(false);
    return () => sync(false);
  }

  const syncDistSlider = setupDualSlider("distMin", "distMax", "distRangeMin", "distRangeMax", "distFill", 0, 180);
  const syncAzSlider = setupDualSlider("azMin", "azMax", "azRangeMin", "azRangeMax", "azFill", -180, 180);

  // Reset filters
  $("btnReset").addEventListener("click", () => {
    $("datacenter").value = "IRIS";
    $("networks").value = "_GSN";
    $("stations").value = "*";
    $("channels").value = "BH?";
    $("distMin").value = 0;
    $("distMax").value = 180;
    $("azMin").value = -180;
    $("azMax").value = 180;
    $("azInvert").checked = false;
    $("timeBeforeVal").value = 60;
    $("timeBeforeUnit").value = "1";
    $("timeAfterVal").value = 600;
    $("timeAfterUnit").value = "1";
    syncDistSlider();
    syncAzSlider();
  });

  // Geodesic helpers for epicenter star & 10/30/60/90 deg distance rings
  function destinationPoint(latDeg, lonDeg, distDeg, bearingDeg) {
    const rad = Math.PI / 180;
    const lat1 = latDeg * rad;
    const lon1 = lonDeg * rad;
    const d = distDeg * rad;
    const brng = bearingDeg * rad;

    const sinLat2 = Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brng);
    const lat2 = Math.asin(Math.max(-1, Math.min(1, sinLat2)));
    const y = Math.sin(brng) * Math.sin(d) * Math.cos(lat1);
    const x = Math.cos(d) - Math.sin(lat1) * Math.sin(lat2);
    const lon2 = lon1 + Math.atan2(y, x);
    let lonOut = ((lon2 / rad + 540) % 360) - 180;
    return [lat2 / rad, lonOut];
  }

  function splitAntimeridian(points) {
    const segments = [];
    let current = [];
    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      if (current.length > 0) {
        const prev = current[current.length - 1];
        if (Math.abs(pt[1] - prev[1]) > 180) {
          segments.push(current);
          current = [];
        }
      }
      current.push(pt);
    }
    if (current.length > 0) segments.push(current);
    return segments;
  }

  function drawEpicenterAndRings(evLat, evLon) {
    ringLayer.clearLayers();
    if (epicenterMarker) {
      map.removeLayer(epicenterMarker);
      epicenterMarker = null;
    }

    const starIcon = L.divIcon({
      className: "epicenter-star-icon",
      html: `<svg width="24" height="24" viewBox="0 0 24 24">
        <polygon points="12,1.5 15.1,8.3 22.5,9.2 17,14.3 18.5,21.6 12,18 5.5,21.6 7,14.3 1.5,9.2 8.9,8.3"
          fill="#f5c518" stroke="#333" stroke-width="1.3"/>
      </svg>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12],
    });
    epicenterMarker = L.marker([evLat, evLon], { icon: starIcon, zIndexOffset: 1000 })
      .bindTooltip(`Epicenter: ${evLat.toFixed(4)}°, ${evLon.toFixed(4)}°`)
      .addTo(map);

    [10, 30, 60, 90].forEach((deg) => {
      const pts = [];
      for (let b = 0; b <= 360; b += 3) {
        pts.push(destinationPoint(evLat, evLon, deg, b));
      }
      splitAntimeridian(pts).forEach((seg) => {
        L.polyline(seg, {
          color: "#ffffff",
          weight: 1.2,
          opacity: 0.7,
          dashArray: "3,3",
          interactive: false,
        }).addTo(ringLayer);
      });

      const labelPt = destinationPoint(evLat, evLon, deg, 90);
      L.marker(labelPt, {
        icon: L.divIcon({
          className: "ring-label",
          html: `<span style="font-size:10px;color:#222;background:rgba(255,255,255,0.7);padding:0 3px;border-radius:2px;">${deg}°</span>`,
          iconSize: [26, 14],
          iconAnchor: [13, 7],
        }),
        interactive: false,
      }).addTo(ringLayer);
    });
  }

  const NETWORK_PALETTE = [
    "#1e6bd6", "#2fa84f", "#e74c3c", "#f39c12", "#8e44ad",
    "#00acc1", "#d81b60", "#5e35b1", "#43a047", "#fb8c00",
    "#3949ab", "#00897b", "#c0ca33", "#6d4c41", "#e53935", "#039be5",
  ];

  function buildNetworkColorMap(stations) {
    const nets = [...new Set(stations.map((s) => s.network || "?"))].sort();
    const mapColors = {};
    nets.forEach((net, idx) => {
      mapColors[net] = NETWORK_PALETTE[idx % NETWORK_PALETTE.length];
    });
    return mapColors;
  }

  function updateNetworkLegend(colorMap) {
    const container = $("legendNetworks");
    const entries = Object.entries(colorMap);
    if (!entries.length) {
      container.innerHTML = `<div class="legend-row" style="color:#666;">No stations loaded</div>`;
      return;
    }
    container.innerHTML = entries
      .map(
        ([net, color]) =>
          `<div class="legend-row"><span class="tri" style="border-bottom-color:${color};"></span> ${escapeHtml(net)}</div>`
      )
      .join("");
  }

  function renderStationMarkers(stations) {
    stationLayer.clearLayers();
    const colorMap = buildNetworkColorMap(stations);
    updateNetworkLegend(colorMap);

    stations.forEach((sta) => {
      const color = colorMap[sta.network || "?"] || NETWORK_PALETTE[0];
      const triIcon = L.divIcon({
        className: "station-tri-icon",
        html: `<svg width="14" height="14" viewBox="0 0 14 14">
          <polygon points="7,1 13,13 1,13" fill="${color}" stroke="#222" stroke-width="1"/>
        </svg>`,
        iconSize: [14, 14],
        iconAnchor: [7, 10],
      });
      const marker = L.marker([sta.latitude, sta.longitude], { icon: triIcon });
      marker.bindTooltip(
        `<strong>${sta.network}.${sta.station}</strong> — ${sta.station_name}<br/>Dist: ${sta.distance_deg}° | Az: ${sta.azimuth_deg}°`
      );
      marker.on("click", () => openStationModal(sta));
      marker.addTo(stationLayer);
    });
  }

  function renderStationTable() {
    const tbody = $("stationTableBody");
    if (!state.stations.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="empty-table-cell">No stations matched your criteria.</td></tr>`;
      $("btnDownloadCsv").disabled = true;
      return;
    }

    $("btnDownloadCsv").disabled = false;
    const key = state.sortKey;
    const dir = state.sortAsc ? 1 : -1;
    const sorted = [...state.stations].sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
      return String(va || "").localeCompare(String(vb || "")) * dir;
    });

    tbody.innerHTML = sorted
      .map((s) => {
        const chList = (s.channels || []).join(", ");
        return `
          <tr>
            <td><a class="station-link" data-id="${s.id}">${s.station}</a></td>
            <td><span class="dc-badge">${s.datacenter}</span></td>
            <td>${s.network}</td>
            <td>${s.latitude.toFixed(2)}°</td>
            <td>${s.longitude.toFixed(2)}°</td>
            <td>${s.distance_deg.toFixed(2)}°</td>
            <td>${s.azimuth_deg.toFixed(2)}°</td>
            <td>${Math.round(s.elevation)} m</td>
            <td>${chList || "—"}</td>
            <td>${escapeHtml(s.station_name)}</td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll(".station-link").forEach((el) => {
      el.addEventListener("click", () => {
        const sta = state.stations.find((x) => x.id === el.dataset.id);
        if (sta) openStationModal(sta);
      });
    });
  }

  // Table header sorting
  document.querySelectorAll("#stationTable thead th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      if (state.sortKey === key) {
        state.sortAsc = !state.sortAsc;
      } else {
        state.sortKey = key;
        state.sortAsc = true;
      }
      document.querySelectorAll("#stationTable thead th .sort-ind").forEach((s) => (s.textContent = ""));
      const ind = th.querySelector(".sort-ind");
      if (ind) ind.textContent = state.sortAsc ? "▲" : "▼";
      renderStationTable();
    });
  });

  // CSV export
  $("btnDownloadCsv").addEventListener("click", () => {
    if (!state.stations.length) return;
    const headers = ["Network", "Station", "Source", "Latitude", "Longitude", "Distance_deg", "Azimuth_deg", "Elevation_m", "Channels", "Station_Name"];
    const rows = state.stations.map((s) => [
      s.network,
      s.station,
      s.datacenter,
      s.latitude,
      s.longitude,
      s.distance_deg,
      s.azimuth_deg,
      s.elevation,
      (s.channels || []).join(" "),
      `"${String(s.station_name || "").replace(/"/g, '""')}"`,
    ]);
    const csv = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "wilber3_stations.csv";
    a.click();
    URL.revokeObjectURL(url);
  });

  function getWindowSeconds(valId, unitId) {
    return Number($(valId).value) * Number($(unitId).value);
  }

  // Get Stations query
  $("filterForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const rawLat = $("evLat").value.trim();
    const rawLon = $("evLon").value.trim();
    const rawTime = $("evTime").value.trim();
    const rawDepth = $("evDepth").value.trim();

    if (!rawLat || !rawLon || !rawTime) {
      $("queryStatus").className = "query-status error";
      $("queryStatus").textContent = "Please enter Latitude, Longitude, and Origin Time (UTC).";
      return;
    }

    const evLat = Number(rawLat);
    const evLon = Number(rawLon);
    const evDepth = rawDepth ? Number(rawDepth) : 10.0;
    const evTime = rawTime;

    const payload = {
      latitude: evLat,
      longitude: evLon,
      depth_km: evDepth,
      origin_time: evTime,
      time_before_sec: getWindowSeconds("timeBeforeVal", "timeBeforeUnit"),
      time_after_sec: getWindowSeconds("timeAfterVal", "timeAfterUnit"),
      datacenter: $("datacenter").value,
      networks: $("networks").value.trim() || "*",
      stations: $("stations").value.trim() || "*",
      channels: $("channels").value.trim() || "*",
      dist_min: Number($("distMin").value),
      dist_max: Number($("distMax").value),
      az_min: Number($("azMin").value),
      az_max: Number($("azMax").value),
      az_invert: $("azInvert").checked,
      max_stations: Number($("maxStations").value),
    };

    state.lastQuery = payload;
    $("btnGetStations").disabled = true;
    $("btnSpinner").classList.remove("hidden");
    $("queryStatus").className = "query-status";
    $("queryStatus").textContent = "Querying FDSN stations via ObsPy…";

    drawEpicenterAndRings(evLat, evLon);
    map.setView([evLat, evLon], Math.max(2, map.getZoom()));

    try {
      const resp = await fetch("/api/stations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || "Station query failed");

      state.stations = data.stations || [];
      renderStationMarkers(state.stations);
      renderStationTable();

      const msg = `Found ${data.total_count} station(s) (showing ${data.returned_count}).`;
      $("queryStatus").textContent = msg;
      $("stationCountSummary").textContent = `Selected ${data.returned_count} out of ${data.total_count} matching stations.`;
    } catch (err) {
      $("queryStatus").className = "query-status error";
      $("queryStatus").textContent = err.message;
    } finally {
      $("btnGetStations").disabled = false;
      $("btnSpinner").classList.add("hidden");
    }
  });

  // Modal logic
  function closeModal() {
    $("stationModalBackdrop").classList.add("hidden");
    state.activeStation = null;
  }
  $("btnModalClose").addEventListener("click", closeModal);
  $("btnModalCloseX").addEventListener("click", closeModal);
  $("stationModalBackdrop").addEventListener("click", (e) => {
    if (e.target === $("stationModalBackdrop")) closeModal();
  });

  async function openStationModal(sta) {
    state.activeStation = sta;
    $("modalTitle").textContent = `${sta.station}: ${sta.station_name}`;
    $("metaNet").textContent = sta.network;
    $("metaSta").textContent = sta.station;
    $("metaLat").textContent = `${sta.latitude.toFixed(2)}°`;
    $("metaLon").textContent = `${sta.longitude.toFixed(2)}°`;
    $("metaElev").textContent = `${Math.round(sta.elevation)} m`;
    $("metaDc").textContent = sta.datacenter;

    // Sync modal time range with global window
    $("modalBeforeVal").value = $("timeBeforeVal").value;
    $("modalBeforeUnit").value = $("timeBeforeUnit").value;
    $("modalBeforeRef").value = "origin";
    $("modalAfterVal").value = $("timeAfterVal").value;
    $("modalAfterUnit").value = $("timeAfterUnit").value;
    $("modalAfterRef").value = "origin";

    // Populate instrument selector from station metadata if available
    const sel = $("instrumentSelect");
    sel.innerHTML = `<option value="*">All Matching Locations</option>`;
    if (sta.locations && sta.locations.length) {
      sta.locations.forEach((loc) => {
        const opt = document.createElement("option");
        opt.value = loc.location;
        const chs = (loc.channels || []).join(", ");
        const desc = loc.sensor ? `${loc.sensor} ` : "";
        opt.textContent = `${loc.location}: ${desc}(Channels: ${chs})`;
        sel.appendChild(opt);
      });
    }

    $("stationModalBackdrop").classList.remove("hidden");
    await fetchAndRenderWaveforms(sta, "*");
  }

  $("instrumentSelect").addEventListener("change", () => {
    if (state.activeStation) {
      fetchAndRenderWaveforms(state.activeStation, $("instrumentSelect").value);
    }
  });

  $("btnModalUpdate").addEventListener("click", () => {
    if (state.activeStation) {
      fetchAndRenderWaveforms(state.activeStation, $("instrumentSelect").value);
    }
  });

  async function fetchAndRenderWaveforms(sta, locationFilter) {
    $("modalLoading").classList.remove("hidden");
    $("modalError").classList.add("hidden");
    $("channelsContainer").innerHTML = "";
    $("phasesTableBody").innerHTML = "";

    const payload = {
      datacenter: sta.datacenter,
      network: sta.network,
      station: sta.station,
      latitude: sta.latitude,
      longitude: sta.longitude,
      ev_latitude: Number($("evLat").value),
      ev_longitude: Number($("evLon").value),
      ev_depth_km: $("evDepth").value.trim() ? Number($("evDepth").value) : 10.0,
      origin_time: $("evTime").value.trim(),
      time_before_sec: getWindowSeconds("modalBeforeVal", "modalBeforeUnit"),
      time_after_sec: getWindowSeconds("modalAfterVal", "modalAfterUnit"),
      start_ref: $("modalBeforeRef").value,
      end_ref: $("modalAfterRef").value,
      channels: $("channels").value.trim() || "*",
      location: locationFilter || "*",
    };

    try {
      const resp = await fetch("/api/waveforms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || "Waveform fetch failed");

      // Refresh instrument dropdown if we were on "*" and server discovered instruments
      if (locationFilter === "*" && data.instruments && data.instruments.length) {
        const sel = $("instrumentSelect");
        const prev = sel.value;
        sel.innerHTML = `<option value="*">All Matching Locations</option>`;
        data.instruments.forEach((inst) => {
          const opt = document.createElement("option");
          opt.value = inst.location;
          const desc = inst.sensor ? `${inst.sensor} ` : "";
          opt.textContent = `${inst.location}: ${desc}(Channels: ${(inst.channels || []).join(", ")})`;
          sel.appendChild(opt);
        });
        sel.value = prev;
      }

      renderPhases(data.phases || []);
      renderChannels(data);
    } catch (err) {
      $("modalError").textContent = err.message;
      $("modalError").classList.remove("hidden");
    } finally {
      $("modalLoading").classList.add("hidden");
    }
  }

  function renderPhases(phases) {
    const tbody = $("phasesTableBody");
    if (!phases.length) {
      tbody.innerHTML = `<tr><td colspan="2">No phase arrivals computed.</td></tr>`;
      return;
    }
    tbody.innerHTML = phases
      .map(
        (p) => `
      <tr>
        <td class="phase-name" style="color:${p.color}">${p.phase}</td>
        <td style="color:${p.color}">
          <div><strong>${p.offset_label}</strong></div>
          <div>${p.utc}</div>
        </td>
      </tr>`
      )
      .join("");
  }

  function renderChannels(wfData) {
    const container = $("channelsContainer");
    const channels = [...(wfData.channels || [])].sort((a, b) => {
      const c = String(a.channel).localeCompare(String(b.channel));
      return c !== 0 ? c : String(a.location).localeCompare(String(b.location));
    });

    if (!channels.length) {
      container.innerHTML = `<div class="no-data-box">Error: No data</div>`;
      return;
    }

    channels.forEach((ch) => {
      const row = document.createElement("div");
      row.className = "channel-row";

      const labelDiv = document.createElement("div");
      labelDiv.className = "channel-label";
      labelDiv.innerHTML = `<span>${escapeHtml(ch.channel)}</span><span class="channel-loc-sub">loc: ${escapeHtml(ch.location || "--")}</span>`;

      const plotCell = document.createElement("div");
      plotCell.className = "channel-plot-cell";

      if (!ch.has_data) {
        plotCell.innerHTML = `
          <div class="channel-plot-top">
            <span></span>
            <span class="muted">No waveform samples</span>
          </div>
          <div class="no-data-box">${escapeHtml(ch.error || "Error: No data")}</div>
        `;
      } else {
        const topBar = document.createElement("div");
        topBar.className = "channel-plot-top";
        topBar.innerHTML = `<span>Rate: ${ch.sample_rate} Hz | Range: [${formatCount(ch.min_val)}, ${formatCount(ch.max_val)}]</span>`;

        const dlLink = document.createElement("a");
        dlLink.className = "download-img-link";
        dlLink.textContent = "Downloadable image";
        dlLink.addEventListener("click", () => downloadSeismogramPng(wfData, ch));
        topBar.appendChild(dlLink);

        const canvas = document.createElement("canvas");
        canvas.className = "waveform-canvas";
        plotCell.appendChild(topBar);
        plotCell.appendChild(canvas);

        requestAnimationFrame(() => drawSeismogramCanvas(canvas, wfData, ch, false));
      }

      row.appendChild(labelDiv);
      row.appendChild(plotCell);
      container.appendChild(row);
    });
  }

  function drawSeismogramCanvas(canvas, wfData, ch, isExport) {
    const dpr = isExport ? 1 : window.devicePixelRatio || 1;
    const cssW = isExport ? 1000 : canvas.clientWidth || 560;
    const cssH = isExport ? 240 : 132;
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;

    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, cssW, cssH);

    const padL = 56;
    const padR = 14;
    const padT = isExport ? 26 : 10;
    const padB = 24;
    const plotW = cssW - padL - padR;
    const plotH = cssH - padT - padB;

    const t0 = wfData.window_start_epoch;
    const t1 = wfData.window_end_epoch;
    const tSpan = Math.max(1e-3, t1 - t0);

    let yMin = ch.min_val;
    let yMax = ch.max_val;
    if (yMin === yMax) {
      yMin -= 1;
      yMax += 1;
    }
    const yPad = (yMax - yMin) * 0.08;
    yMin -= yPad;
    yMax += yPad;

    const xOf = (t) => padL + ((t - t0) / tSpan) * plotW;
    const yOf = (v) => padT + (1 - (v - yMin) / (yMax - yMin)) * plotH;

    // Plot border
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, plotW, plotH);

    // Export title
    if (isExport) {
      ctx.fillStyle = "#222";
      ctx.font = "bold 13px sans-serif";
      ctx.fillText(
        `${wfData.network}.${wfData.station}.${ch.location}.${ch.channel}  (${wfData.window_start_utc} – ${wfData.window_end_utc} UTC)`,
        padL,
        17
      );
    }

    // Origin time dashed marker
    if (wfData.origin_epoch >= t0 && wfData.origin_epoch <= t1) {
      const xo = xOf(wfData.origin_epoch);
      ctx.save();
      ctx.strokeStyle = "#666";
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(xo, padT);
      ctx.lineTo(xo, padT + plotH);
      ctx.stroke();
      ctx.restore();
    }

    // Phase arrival vertical lines
    (wfData.phases || []).forEach((p) => {
      if (p.epoch >= t0 && p.epoch <= t1) {
        const xp = xOf(p.epoch);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(xp, padT);
        ctx.lineTo(xp, padT + plotH);
        ctx.stroke();
        ctx.fillStyle = p.color;
        ctx.font = "bold 10px sans-serif";
        ctx.fillText(p.phase, xp + 3, padT + 11);
      }
    });

    // Waveform trace
    ctx.strokeStyle = "#111111";
    ctx.lineWidth = isExport ? 1.2 : 1.0;
    (ch.segments || []).forEach((seg) => {
      const vals = seg.values;
      if (!vals || !vals.length) return;
      ctx.beginPath();
      for (let i = 0; i < vals.length; i++) {
        const x = xOf(seg.start_epoch + i * seg.dt);
        const y = yOf(vals[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });

    // Y-axis ticks
    ctx.fillStyle = "#444";
    ctx.font = "10px sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(formatCount(ch.max_val), padL - 4, padT + 10);
    ctx.fillText(formatCount(ch.min_val), padL - 4, padT + plotH);

    // X-axis UTC timestamps (start, mid, end)
    ctx.textAlign = "left";
    ctx.fillText(formatUtcShort(t0), padL, padT + plotH + 15);
    ctx.textAlign = "center";
    ctx.fillText(formatUtcShort((t0 + t1) / 2), padL + plotW / 2, padT + plotH + 15);
    ctx.textAlign = "right";
    ctx.fillText(formatUtcShort(t1), padL + plotW, padT + plotH + 15);
  }

  function downloadSeismogramPng(wfData, ch) {
    const offscreen = document.createElement("canvas");
    drawSeismogramCanvas(offscreen, wfData, ch, true);
    const url = offscreen.toDataURL("image/png");
    const a = document.createElement("a");
    a.href = url;
    a.download = `${wfData.network}.${wfData.station}.${ch.location}.${ch.channel}.png`;
    a.click();
  }

  function formatUtcShort(epochSec) {
    const d = new Date(epochSec * 1000);
    return d.toISOString().slice(11, 19);
  }

  function formatCount(v) {
    if (v === undefined || v === null) return "0";
    const abs = Math.abs(v);
    if (abs >= 1e5 || (abs > 0 && abs < 1e-2)) return v.toExponential(2);
    return Math.round(v).toString();
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Initial state on load
  updateNetworkLegend({});
  if ($("evLat").value.trim() && $("evLon").value.trim()) {
    drawEpicenterAndRings(Number($("evLat").value), Number($("evLon").value));
  }
})();

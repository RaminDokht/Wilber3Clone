# Wilber3Clone.jl

A Julia web application package that replicates the **IRIS / EarthScope Wilber 3 Station Finder** interface, backed by Python's **ObsPy** (`obspy.clients.fdsn`, `obspy.geodetics`, `obspy.taup`).

## Features

- **Manual Event Input**: Enter Earthquake Latitude, Longitude, Origin Time (UTC), Depth (km), Magnitude, and Description directly in the top event bar.
- **Wildcard Code Filtering (`*` and `?`)**: Filter by **Networks**, **Stations** (new), and **Channels** using comma-separated patterns with `*` and `?` wildcards.
- **Spatial Filtering**: Dual-handle **Distance Range (`0°–180°`)** and **Azimuth Range (`-180°–180°` + Invert)** sliders.
- **Mandatory Seismogram Window**: Specify **Time Before Origin** and **Time After Origin** (seconds or minutes) for both station availability queries and waveform plotting.
- **Interactive Wilber 3 Map & Table**: Epicenter star, concentric `10°/30°/60°/90°` geodesic distance rings, network-colored station triangles with dynamic legend, and a sortable station table with CSV export.
- **Station Info & Alphabetical Waveforms Modal**: Click any station to view metadata, theoretical `iasp91` TauP phase arrivals (`P`, `PP`, `S`, `SS`), adjustable **Time Range** (`Origin`, `P arrival`, or `S arrival` for both `From` and `until`), and waveforms for all requested channels sorted strictly alphabetically (with downloadable PNGs and graceful `Error: No data` handling).

## Prerequisites

- **Julia** (`>= 1.10`)
- **Python** with **ObsPy** installed (e.g., via `conda`/`mamba`: `conda install -c conda-forge obspy` or `pip install obspy`)

---

## How to Run

### 1. From the Terminal

From inside the cloned `Wilber3Clone` repository directory (press `Ctrl+C` to stop):

```bash
julia --project=. -e 'using Pkg; Pkg.instantiate(); using Wilber3Clone; run_app(port=8080, open_browser=true)'
```

Once dependencies are instantiated, subsequent launches only need:

```bash
julia --project=. -e 'using Wilber3Clone; run_app(port=8080, open_browser=true)'
```

To use a different port or disable auto-opening the browser:

```bash
julia --project=. -e 'using Wilber3Clone; run_app(port=8090, open_browser=false)'
```

Then open `http://127.0.0.1:8080` (or your chosen port) in your browser.

---

### 2. Inside the Julia Environment (REPL / Scripts)

#### Option A: Activate a local clone
```julia
using Pkg
Pkg.activate("/path/to/Wilber3Clone") # or "." if Julia was started in the repo directory
Pkg.instantiate()
using Wilber3Clone

# Optional: verify the discovered Python + ObsPy environment
check_obspy()

# Start the server (blocking mode; press Ctrl+C to stop)
run_app(port = 8080, open_browser = true)
```

#### Option B: Install into your default Julia environment
From GitHub:
```julia
using Pkg
Pkg.add(url = "https://github.com/<your-username>/Wilber3Clone.jl")
```
Or from a local clone:
```julia
using Pkg
Pkg.develop(path = "/path/to/Wilber3Clone")
```
Afterward, load it from any Julia session without `Pkg.activate`:
```julia
using Wilber3Clone
run_app(port = 8080, open_browser = true)
```

#### Non-blocking REPL Mode
To keep using the Julia REPL while the web app is running:
```julia
using Wilber3Clone

server = run_app(port = 8080, open_browser = true, blocking = false)

# ... continue working in the REPL ...

# Stop the HTTP server and background ObsPy worker when finished:
stop_app()
```

---

## Python / ObsPy Configuration

`Wilber3Clone` automatically searches `ENV["WILBER3_PYTHON"]`, `CONDA_PREFIX`, Miniforge/Miniconda/Anaconda environments, and `PATH` for a Python binary with `obspy` installed. To force a specific Python executable:

```julia
ENV["WILBER3_PYTHON"] = "/path/to/python"
# or pass directly:
run_app(port = 8080, python_path = "/path/to/python")
```

## Running Tests

From the repository root:

```bash
julia --project=. -e 'using Pkg; Pkg.test()'
```
<img width="1276" height="903" alt="Wilber3Clone" src="https://github.com/user-attachments/assets/6a1ae6eb-03c7-4e4b-81ca-3f6cc5311131" />

<img width="859" height="852" alt="Wilber3Clone_waveform_finder" src="https://github.com/user-attachments/assets/636158c9-51fd-47d0-9a14-e2a6d03c0faa" />

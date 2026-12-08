using Dates

"""
    wildcard_to_regex(pattern::AbstractString) -> Regex

Convert a SEED wildcard pattern (`*` matches 0+ chars, `?` matches 1 char)
into an anchored, case-insensitive `Regex`.
"""
function wildcard_to_regex(pattern::AbstractString)
    pat = strip(String(pattern))
    isempty(pat) && return r"^.*$"i
    buf = IOBuffer()
    write(buf, "^")
    for c in pat
        if c == '*'
            write(buf, ".*")
        elseif c == '?'
            write(buf, ".")
        elseif c in ('\\', '.', '+', '^', '$', '(', ')', '[', ']', '{', '}', '|')
            write(buf, '\\', c)
        else
            write(buf, c)
        end
    end
    write(buf, "\$")
    return Regex(String(take!(buf)), "i")
end

"""
    matches_wildcard(value::AbstractString, pattern_csv::AbstractString) -> Bool

Return `true` if `value` matches any comma-separated wildcard pattern in `pattern_csv`.
"""
function matches_wildcard(value::AbstractString, pattern_csv::AbstractString)
    val = strip(String(value))
    raw = strip(String(pattern_csv))
    isempty(raw) && return true
    for part in split(raw, ',')
        p = strip(part)
        isempty(p) && continue
        occursin(wildcard_to_regex(p), val) && return true
    end
    return false
end

"""
    sort_channels_alphabetically(channels::AbstractVector{<:AbstractString}) -> Vector{String}

Return a new vector of channel codes sorted strictly alphabetically.
"""
function sort_channels_alphabetically(channels::AbstractVector{<:AbstractString})
    return sort(String.(channels))
end

"""
    sort_channels_alphabetically(items::AbstractVector) -> Vector

Sort channel dictionaries strictly alphabetically by `"channel"` (and `"location"` as tie-breaker).
"""
function sort_channels_alphabetically(items::AbstractVector)
    isempty(items) && return collect(items)
    first(items) isa AbstractDict || throw(MethodError(sort_channels_alphabetically, (items,)))
    return sort(collect(items); by = x -> (String(get(x, "channel", "")), String(get(x, "location", ""))))
end

function _parse_float(val, name::String)
    if val isa Number
        return Float64(val)
    elseif val isa AbstractString
        parsed = tryparse(Float64, strip(val))
        parsed === nothing && throw(ArgumentError("Invalid numeric value for `$name`: $val"))
        return parsed
    end
    throw(ArgumentError("Missing or invalid `$name`"))
end

function _normalize_utc_string(raw::AbstractString)
    s = strip(String(raw))
    isempty(s) && throw(ArgumentError("Origin time cannot be empty"))
    # Accept "YYYY-MM-DD HH:MM:SS" or ISO-8601 "YYYY-MM-DDTHH:MM:SSZ"
    s = replace(s, " " => "T")
    s = replace(s, r"Z$"i => "")
    # Validate parseability with Dates
    for fmt in (
        dateformat"yyyy-mm-ddTHH:MM:SS.s",
        dateformat"yyyy-mm-ddTHH:MM:SS",
        dateformat"yyyy-mm-ddTHH:MM",
    )
        dt = tryparse(DateTime, s, fmt)
        dt !== nothing && return Dates.format(dt, dateformat"yyyy-mm-ddTHH:MM:SS.sss")
    end
    throw(ArgumentError("Invalid UTC origin time format: `$raw`. Expected YYYY-MM-DD HH:MM:SS or ISO-8601."))
end

"""
    validate_station_query(params::AbstractDict) -> Dict{String, Any}

Validate and normalize incoming `/api/stations` parameters.
"""
function validate_station_query(params::AbstractDict)
    lat = _parse_float(get(params, "latitude", nothing), "latitude")
    lon = _parse_float(get(params, "longitude", nothing), "longitude")
    (-90.0 <= lat <= 90.0) || throw(ArgumentError("Latitude must be between -90 and 90"))
    (-180.0 <= lon <= 180.0) || throw(ArgumentError("Longitude must be between -180 and 180"))

    depth_km = _parse_float(get(params, "depth_km", 10.0), "depth_km")
    depth_km >= 0.0 || throw(ArgumentError("Depth must be >= 0 km"))

    origin_time = _normalize_utc_string(string(get(params, "origin_time", "")))

    t_before = _parse_float(get(params, "time_before_sec", 60.0), "time_before_sec")
    t_after = _parse_float(get(params, "time_after_sec", 600.0), "time_after_sec")
    t_before >= 0.0 || throw(ArgumentError("Time before origin must be >= 0 seconds"))
    t_after > 0.0 || throw(ArgumentError("Time after origin must be > 0 seconds"))

    dist_min = _parse_float(get(params, "dist_min", 0.0), "dist_min")
    dist_max = _parse_float(get(params, "dist_max", 180.0), "dist_max")
    (0.0 <= dist_min <= 180.0 && 0.0 <= dist_max <= 180.0 && dist_min <= dist_max) ||
        throw(ArgumentError("Distance range must satisfy 0 <= min <= max <= 180°"))

    az_min = _parse_float(get(params, "az_min", -180.0), "az_min")
    az_max = _parse_float(get(params, "az_max", 180.0), "az_max")
    (-180.0 <= az_min <= 180.0 && -180.0 <= az_max <= 180.0 && az_min <= az_max) ||
        throw(ArgumentError("Azimuth range must satisfy -180 <= min <= max <= 180°"))

    az_invert = Bool(get(params, "az_invert", false))
    networks = strip(string(get(params, "networks", "*")))
    stations = strip(string(get(params, "stations", "*")))
    channels = strip(string(get(params, "channels", "*")))
    isempty(networks) && (networks = "*")
    isempty(stations) && (stations = "*")
    isempty(channels) && (channels = "*")

    datacenter = strip(string(get(params, "datacenter", "IRIS")))
    isempty(datacenter) && (datacenter = "IRIS")

    max_stations = Int(round(_parse_float(get(params, "max_stations", 5000), "max_stations")))
    max_stations = clamp(max_stations, 1, 10000)

    return Dict{String, Any}(
        "latitude" => lat,
        "longitude" => lon,
        "depth_km" => depth_km,
        "origin_time" => origin_time,
        "time_before_sec" => t_before,
        "time_after_sec" => t_after,
        "networks" => networks,
        "stations" => stations,
        "channels" => channels,
        "dist_min" => dist_min,
        "dist_max" => dist_max,
        "az_min" => az_min,
        "az_max" => az_max,
        "az_invert" => az_invert,
        "datacenter" => datacenter,
        "max_stations" => max_stations,
    )
end

"""
    validate_waveform_query(params::AbstractDict) -> Dict{String, Any}

Validate and normalize incoming `/api/waveforms` parameters.
"""
function validate_waveform_query(params::AbstractDict)
    net = strip(string(get(params, "network", "")))
    sta = strip(string(get(params, "station", "")))
    isempty(net) && throw(ArgumentError("Missing `network`"))
    isempty(sta) && throw(ArgumentError("Missing `station`"))

    sta_lat = _parse_float(get(params, "latitude", nothing), "latitude")
    sta_lon = _parse_float(get(params, "longitude", nothing), "longitude")
    ev_lat = _parse_float(get(params, "ev_latitude", nothing), "ev_latitude")
    ev_lon = _parse_float(get(params, "ev_longitude", nothing), "ev_longitude")
    ev_depth_km = _parse_float(get(params, "ev_depth_km", 10.0), "ev_depth_km")
    origin_time = _normalize_utc_string(string(get(params, "origin_time", "")))

    t_before = _parse_float(get(params, "time_before_sec", 60.0), "time_before_sec")
    t_after = _parse_float(get(params, "time_after_sec", 600.0), "time_after_sec")
    t_before >= 0.0 || throw(ArgumentError("Time before reference must be >= 0 seconds"))
    t_after >= 0.0 || throw(ArgumentError("Time after reference must be >= 0 seconds"))

    start_ref = strip(string(get(params, "start_ref", "origin")))
    end_ref = strip(string(get(params, "end_ref", "origin")))
    start_ref in ("origin", "P", "S") || throw(ArgumentError("Invalid start_ref: `$start_ref`"))
    end_ref in ("origin", "P", "S") || throw(ArgumentError("Invalid end_ref: `$end_ref`"))
    if start_ref == "origin" && end_ref == "origin" && (t_before + t_after <= 0.0)
        throw(ArgumentError("Time window must have positive duration"))
    end

    channels = strip(string(get(params, "channels", "*")))
    isempty(channels) && (channels = "*")

    location = strip(string(get(params, "location", "*")))
    isempty(location) && (location = "*")

    datacenter = strip(string(get(params, "datacenter", "IRIS")))
    isempty(datacenter) && (datacenter = "IRIS")

    return Dict{String, Any}(
        "datacenter" => datacenter,
        "network" => net,
        "station" => sta,
        "latitude" => sta_lat,
        "longitude" => sta_lon,
        "ev_latitude" => ev_lat,
        "ev_longitude" => ev_lon,
        "ev_depth_km" => max(0.0, ev_depth_km),
        "origin_time" => origin_time,
        "time_before_sec" => t_before,
        "time_after_sec" => t_after,
        "start_ref" => start_ref,
        "end_ref" => end_ref,
        "channels" => channels,
        "location" => location,
    )
end

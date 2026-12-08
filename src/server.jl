using HTTP
using JSON3

const WEB_DIR = normpath(joinpath(@__DIR__, "web"))

function _content_type(path::AbstractString)
    endswith(path, ".html") && return "text/html; charset=utf-8"
    endswith(path, ".css")  && return "text/css; charset=utf-8"
    endswith(path, ".js")   && return "application/javascript; charset=utf-8"
    endswith(path, ".png")  && return "image/png"
    endswith(path, ".svg")  && return "image/svg+xml"
    return "application/octet-stream"
end

function _json_response(status::Int, data)
    return HTTP.Response(
        status,
        ["Content-Type" => "application/json; charset=utf-8", "Cache-Control" => "no-store"],
        JSON3.write(data),
    )
end

function build_router(worker::ObsPyWorker)
    function handle_request(req::HTTP.Request)
        target = HTTP.URI(req.target).path

        if req.method == "GET"
            if target == "/api/health"
                try
                    w_health = worker_get(worker, "/health")
                    return _json_response(200, Dict("status" => "ok", "worker" => w_health))
                catch e
                    return _json_response(500, Dict("status" => "error", "error" => sprint(showerror, e)))
                end
            end

            rel = target == "/" ? "index.html" : lstrip(target, '/')
            file_path = normpath(joinpath(WEB_DIR, rel))
            if !startswith(file_path, WEB_DIR) || !isfile(file_path)
                return HTTP.Response(404, ["Content-Type" => "text/plain"], "Not Found")
            end
            return HTTP.Response(
                200,
                ["Content-Type" => _content_type(file_path), "Cache-Control" => "no-store"],
                read(file_path),
            )
        elseif req.method == "POST"
            if target == "/api/stations"
                try
                    raw = String(req.body)
                    params = isempty(raw) ? Dict{String, Any}() : JSON3.read(raw, Dict{String, Any})
                    validated = validate_station_query(params)
                    result = worker_post(worker, "/stations", validated)
                    return _json_response(200, result)
                catch e
                    status = e isa ArgumentError ? 400 : 500
                    return _json_response(status, Dict("error" => sprint(showerror, e)))
                end
            elseif target == "/api/waveforms"
                try
                    raw = String(req.body)
                    params = isempty(raw) ? Dict{String, Any}() : JSON3.read(raw, Dict{String, Any})
                    validated = validate_waveform_query(params)
                    result = worker_post(worker, "/waveforms", validated)
                    if haskey(result, "channels") && result["channels"] isa AbstractVector
                        result["channels"] = sort_channels_alphabetically(result["channels"])
                    end
                    return _json_response(200, result)
                catch e
                    status = e isa ArgumentError ? 400 : 500
                    return _json_response(status, Dict("error" => sprint(showerror, e)))
                end
            end
        end

        return HTTP.Response(404, ["Content-Type" => "text/plain"], "Not Found")
    end

    return handle_request
end

module Wilber3Clone

using Dates
using HTTP
using JSON3
using Sockets

export run_app, stop_app, check_obspy
export wildcard_to_regex, matches_wildcard, sort_channels_alphabetically
export validate_station_query, validate_waveform_query

include("filters.jl")
include("python_bridge.jl")
include("server.jl")

const _ACTIVE_SERVER = Ref{Union{HTTP.Server, Nothing}}(nothing)
const _ACTIVE_WORKER = Ref{Union{ObsPyWorker, Nothing}}(nothing)

function _open_url_in_browser(url::String)
    try
        if Sys.islinux()
            run(`xdg-open $url`; wait = false)
        elseif Sys.isapple()
            run(`open $url`; wait = false)
        elseif Sys.iswindows()
            run(`cmd /c start "" $url`; wait = false)
        end
    catch
    end
end

"""
    stop_app()

Stop the running Wilber3Clone HTTP server and its background ObsPy worker.
"""
function stop_app()
    if _ACTIVE_SERVER[] !== nothing
        try
            close(_ACTIVE_SERVER[])
        catch
        end
        _ACTIVE_SERVER[] = nothing
    end
    if _ACTIVE_WORKER[] !== nothing
        stop_worker!(_ACTIVE_WORKER[])
        _ACTIVE_WORKER[] = nothing
    end
    return nothing
end

"""
    run_app(; host="127.0.0.1", port=8080, python_path=nothing, open_browser=false, blocking=true)

Start the Wilber3Clone web application and background ObsPy worker.
"""
function run_app(;
    host::AbstractString = "127.0.0.1",
    port::Integer = 8080,
    python_path::Union{AbstractString, Nothing} = nothing,
    open_browser::Bool = false,
    blocking::Bool = true,
)
    stop_app()

    py, ver = if python_path === nothing
        find_obspy_python()
    else
        v = _test_python_obspy(python_path)
        v === nothing && error("Provided python_path `$python_path` does not have obspy installed.")
        (String(python_path), v)
    end

    worker = ObsPyWorker(py)
    worker_port = start_worker!(worker)
    _ACTIVE_WORKER[] = worker

    router = build_router(worker)
    server = HTTP.serve!(router, String(host), Int(port); verbose = false)
    _ACTIVE_SERVER[] = server

    atexit(stop_app)

    url = "http://$(host):$(port)"
    @info "Wilber3Clone running" url=url obspy_version=ver worker_port=worker_port

    open_browser && _open_url_in_browser(url)

    if blocking
        try
            wait(server)
        catch e
            if !(e isa InterruptException)
                rethrow(e)
            end
        finally
            stop_app()
        end
    end

    return server
end

end # module

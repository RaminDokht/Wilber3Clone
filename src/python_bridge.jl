using HTTP
using JSON3

mutable struct ObsPyWorker
    python_path::String
    script_path::String
    port::Int
    proc::Union{Base.Process, Nothing}
    lock::ReentrantLock
end

function ObsPyWorker(python_path::String)
    script_path = normpath(joinpath(@__DIR__, "python", "obspy_worker.py"))
    return ObsPyWorker(python_path, script_path, 0, nothing, ReentrantLock())
end

function _test_python_obspy(py::AbstractString)
    isempty(py) && return nothing
    isfile(py) || Sys.which(py) !== nothing || return nothing
    try
        out = read(pipeline(`$py -c "import obspy; print(obspy.__version__)"`; stderr = devnull), String)
        ver = strip(out)
        isempty(ver) && return nothing
        return ver
    catch
        return nothing
    end
end

"""
    find_obspy_python() -> Tuple{String, String}

Locate a Python executable with `obspy` installed and return `(python_path, obspy_version)`.
Checks `ENV["WILBER3_PYTHON"]`, active Conda prefix, Miniforge/Miniconda/Anaconda envs, and PATH.
"""
function find_obspy_python()
    candidates = String[]

    if haskey(ENV, "WILBER3_PYTHON") && !isempty(strip(ENV["WILBER3_PYTHON"]))
        push!(candidates, strip(ENV["WILBER3_PYTHON"]))
    end
    if haskey(ENV, "CONDA_PREFIX") && !isempty(strip(ENV["CONDA_PREFIX"]))
        push!(candidates, joinpath(ENV["CONDA_PREFIX"], "bin", "python"))
    end

    home = homedir()
    for base in ("miniforge3", "miniconda3", "anaconda3", "mambaforge")
        root = joinpath(home, base)
        isdir(root) || continue
        push!(candidates, joinpath(root, "bin", "python"))
        envs_dir = joinpath(root, "envs")
        if isdir(envs_dir)
            for env_name in sort(readdir(envs_dir))
                push!(candidates, joinpath(envs_dir, env_name, "bin", "python"))
            end
        end
    end

    for cmd_name in ("python3", "python")
        p = Sys.which(cmd_name)
        p !== nothing && push!(candidates, p)
    end

    seen = Set{String}()
    for c in candidates
        c in seen && continue
        push!(seen, c)
        ver = _test_python_obspy(c)
        if ver !== nothing
            return (c, ver)
        end
    end

    error("Could not find a Python executable with `obspy` installed. Set ENV[\"WILBER3_PYTHON\"] to your ObsPy Python binary.")
end

"""
    check_obspy() -> NamedTuple{(:python, :version), Tuple{String, String}}

Verify and print the discovered Python + ObsPy installation.
"""
function check_obspy()
    py, ver = find_obspy_python()
    @info "ObsPy environment ready" python=py obspy_version=ver
    return (python = py, version = ver)
end

function start_worker!(worker::ObsPyWorker)
    lock(worker.lock) do
        if worker.proc !== nothing && process_running(worker.proc) && worker.port > 0
            return worker.port
        end

        out_pipe = Pipe()
        cmd = Cmd(`$(worker.python_path) -u $(worker.script_path) --port 0`)
        proc = open(pipeline(cmd; stdout = out_pipe, stderr = stderr); write = false)
        close(out_pipe.in)

        ready_line = ""
        t0 = time()
        while time() - t0 < 25.0
            if eof(out_pipe)
                break
            end
            line = strip(readline(out_pipe))
            if startswith(line, "READY ")
                ready_line = line
                break
            end
        end

        if isempty(ready_line)
            try
                kill(proc)
            catch
            end
            error("ObsPy worker failed to start within timeout.")
        end

        port = parse(Int, split(ready_line, ' ')[2])
        worker.proc = proc
        worker.port = port

        # Keep draining stdout asynchronously so the pipe never blocks
        @async begin
            try
                while !eof(out_pipe)
                    readline(out_pipe)
                end
            catch
            end
        end

        return port
    end
end

function stop_worker!(worker::ObsPyWorker)
    lock(worker.lock) do
        if worker.proc !== nothing
            try
                if process_running(worker.proc)
                    kill(worker.proc)
                end
            catch
            end
            worker.proc = nothing
            worker.port = 0
        end
    end
end

function ensure_worker!(worker::ObsPyWorker)
    if worker.proc === nothing || !process_running(worker.proc) || worker.port <= 0
        return start_worker!(worker)
    end
    return worker.port
end

function worker_get(worker::ObsPyWorker, endpoint::String)
    port = ensure_worker!(worker)
    url = "http://127.0.0.1:$(port)$(endpoint)"
    resp = HTTP.get(url; readtimeout = 30)
    return JSON3.read(String(resp.body), Dict{String, Any})
end

function worker_post(worker::ObsPyWorker, endpoint::String, payload::AbstractDict)
    port = ensure_worker!(worker)
    url = "http://127.0.0.1:$(port)$(endpoint)"
    body = JSON3.write(payload)
    resp = HTTP.post(
        url,
        ["Content-Type" => "application/json"],
        body;
        readtimeout = 120,
        status_exception = false,
    )
    data = JSON3.read(String(resp.body), Dict{String, Any})
    if resp.status >= 400
        err_msg = get(data, "error", "ObsPy worker error (HTTP $(resp.status))")
        error(String(err_msg))
    end
    return data
end

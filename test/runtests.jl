using Test
using HTTP
using JSON3
using Wilber3Clone

@testset "Wilber3Clone.jl" begin
    @testset "Wildcard matching" begin
        @test matches_wildcard("BHZ", "BH?")
        @test matches_wildcard("bh1", "BH?")
        @test !matches_wildcard("HHZ", "BH?")
        @test matches_wildcard("HHZ", "BH?,HH*")
        @test matches_wildcard("COLA", "COL?")
        @test !matches_wildcard("COLAA", "COL?")
        @test matches_wildcard("SKGA", "A*,SK*")
    end

    @testset "Alphabetical channel sorting" begin
        @test sort_channels_alphabetically(["BHZ", "BHE", "BHN"]) == ["BHE", "BHN", "BHZ"]
        @test sort_channels_alphabetically(["HHZ", "BH2", "BH1"]) == ["BH1", "BH2", "HHZ"]

        items = [
            Dict("channel" => "BHZ", "location" => "00"),
            Dict("channel" => "BH1", "location" => "10"),
            Dict("channel" => "BH1", "location" => "00"),
            Dict("channel" => "BH2", "location" => "00"),
        ]
        sorted = sort_channels_alphabetically(items)
        @test [(x["channel"], x["location"]) for x in sorted] == [
            ("BH1", "00"),
            ("BH1", "10"),
            ("BH2", "00"),
            ("BHZ", "00"),
        ]
    end

    @testset "Parameter validation" begin
        valid = validate_station_query(Dict(
            "latitude" => 60.2235,
            "longitude" => -141.1937,
            "depth_km" => 13.3,
            "origin_time" => "2022-09-29 23:08:10",
            "time_before_sec" => 60,
            "time_after_sec" => 600,
            "networks" => "_GSN",
            "stations" => "*",
            "channels" => "BH?",
            "dist_min" => 0,
            "dist_max" => 180,
            "az_min" => -180,
            "az_max" => 180,
            "az_invert" => false,
        ))
        @test valid["origin_time"] == "2022-09-29T23:08:10.000"
        @test valid["stations"] == "*"

        @test_throws ArgumentError validate_station_query(Dict(
            "latitude" => 95.0,
            "longitude" => 0.0,
            "origin_time" => "2022-09-29 23:08:10",
        ))
        @test_throws ArgumentError validate_station_query(Dict(
            "latitude" => 0.0,
            "longitude" => 0.0,
            "origin_time" => "2022-09-29 23:08:10",
            "time_after_sec" => 0,
        ))
        @test_throws ArgumentError validate_station_query(Dict(
            "latitude" => 0.0,
            "longitude" => 0.0,
            "origin_time" => "not-a-date",
        ))
    end

    @testset "Live server & ObsPy integration" begin
        info = check_obspy()
        @test isfile(info.python)

        test_port = 18923
        server = run_app(port = test_port, blocking = false)
        try
            # 1. Static index page
            r_home = HTTP.get("http://127.0.0.1:$(test_port)/")
            @test r_home.status == 200
            @test occursin("Wilber 3: Select Stations", String(r_home.body))

            # 2. Health endpoint
            r_health = HTTP.get("http://127.0.0.1:$(test_port)/api/health")
            @test r_health.status == 200
            h_json = JSON3.read(String(r_health.body))
            @test h_json["status"] == "ok"

            # 3. Station search (Yakutat event, _GSN, BH?)
            r_sta = HTTP.post(
                "http://127.0.0.1:$(test_port)/api/stations",
                ["Content-Type" => "application/json"],
                JSON3.write(Dict(
                    "latitude" => 60.2235,
                    "longitude" => -141.1937,
                    "depth_km" => 13.3,
                    "origin_time" => "2022-09-29 23:08:10",
                    "time_before_sec" => 60,
                    "time_after_sec" => 600,
                    "datacenter" => "IRIS",
                    "networks" => "_GSN",
                    "stations" => "COLA,CMB",
                    "channels" => "BH?",
                    "dist_min" => 0,
                    "dist_max" => 90,
                    "az_min" => -180,
                    "az_max" => 180,
                    "az_invert" => false,
                )),
            )
            @test r_sta.status == 200
            sta_json = JSON3.read(String(r_sta.body))
            @test sta_json["returned_count"] >= 1

            # 4. Waveform fetch with data (NCEDC BK.CMB) — verify alphabetical channel sort
            r_wf = HTTP.post(
                "http://127.0.0.1:$(test_port)/api/waveforms",
                ["Content-Type" => "application/json"],
                JSON3.write(Dict(
                    "datacenter" => "NCEDC",
                    "network" => "BK",
                    "station" => "CMB",
                    "latitude" => 38.0345,
                    "longitude" => -120.3865,
                    "ev_latitude" => 60.2235,
                    "ev_longitude" => -141.1937,
                    "ev_depth_km" => 13.3,
                    "origin_time" => "2022-09-29 23:08:10",
                    "time_before_sec" => 60,
                    "time_after_sec" => 600,
                    "channels" => "BH?",
                    "location" => "00",
                )),
            )
            @test r_wf.status == 200
            wf_json = JSON3.read(String(r_wf.body))
            ch_names = [String(c["channel"]) for c in wf_json["channels"]]
            @test wf_json["channels"] |> length >= 3
            @test ch_names == sort(ch_names)
            @test length(wf_json["phases"]) >= 4
            @test any(c -> c["has_data"] == true, wf_json["channels"])

            # 4b. Waveform fetch anchored to P arrival and S arrival
            r_wf_ps = HTTP.post(
                "http://127.0.0.1:$(test_port)/api/waveforms",
                ["Content-Type" => "application/json"],
                JSON3.write(Dict(
                    "datacenter" => "NCEDC",
                    "network" => "BK",
                    "station" => "CMB",
                    "latitude" => 38.0345,
                    "longitude" => -120.3865,
                    "ev_latitude" => 60.2235,
                    "ev_longitude" => -141.1937,
                    "ev_depth_km" => 13.3,
                    "origin_time" => "2022-09-29 23:08:10",
                    "time_before_sec" => 30,
                    "time_after_sec" => 60,
                    "start_ref" => "P",
                    "end_ref" => "S",
                    "channels" => "BHZ",
                    "location" => "00",
                )),
            )
            @test r_wf_ps.status == 200
            wf_ps_json = JSON3.read(String(r_wf_ps.body))
            @test wf_ps_json["window_start_epoch"] > wf_ps_json["origin_epoch"]
            @test wf_ps_json["window_end_epoch"] > wf_ps_json["window_start_epoch"]

            # 5. Waveform fetch with no data (IRIS PN.SKGA) — matches user's screenshot
            r_nodata = HTTP.post(
                "http://127.0.0.1:$(test_port)/api/waveforms",
                ["Content-Type" => "application/json"],
                JSON3.write(Dict(
                    "datacenter" => "IRIS",
                    "network" => "PN",
                    "station" => "SKGA",
                    "latitude" => 59.47,
                    "longitude" => -135.31,
                    "ev_latitude" => 60.2235,
                    "ev_longitude" => -141.1937,
                    "ev_depth_km" => 13.3,
                    "origin_time" => "2022-09-29 23:08:10",
                    "time_before_sec" => 60,
                    "time_after_sec" => 600,
                    "channels" => "BHZ",
                    "location" => "*",
                )),
            )
            @test r_nodata.status == 200
            nd_json = JSON3.read(String(r_nodata.body))
            @test length(nd_json["channels"]) >= 1
            @test nd_json["channels"][1]["has_data"] == false
            @test occursin("No data", String(nd_json["channels"][1]["error"]))
        finally
            stop_app()
        end
    end
end

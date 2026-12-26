#include "modeld/fmp4.hpp"
#include "modeld/session.hpp"
#include <atomic>
#include <cmath>
#include <fstream>
#include <future>
#include <iostream>
#include <map>
#include <mutex>
#include <sys/stat.h>
#include <thread>
namespace {
using namespace modeld;
void check(bool value, const char *message) {
    if (!value)
        throw std::runtime_error(message);
}
struct TempFile {
    std::filesystem::path path =
        std::filesystem::temp_directory_path() / ("modeld-test-" + random_id());
    explicit TempFile(const std::string &text) {
        std::ofstream f(path);
        f << text;
        ::chmod(path.c_str(), 0600);
    }
    ~TempFile() {
        std::filesystem::remove(path);
    }
};
struct Server {
    httplib::Server http;
    int port = http.bind_to_any_port("127.0.0.1");
    std::thread listener;
    void start() {
        listener = std::thread([this] { http.listen_after_bind(); });
    }
    ~Server() {
        http.stop();
        if (listener.joinable())
            listener.join();
    }
};
const std::string id(32, 'a');
Json manifest(double duration = 32) {
    return {{"schema", 2},
            {"media",
             {{"width", 320},
              {"height", 180},
              {"duration_seconds", duration},
              {"source_fps", 30},
              {"output_fps", 60},
              {"segment_seconds", 2},
              {"segment_count", static_cast<int>(std::ceil(std::ceil(duration * 60) / 120))},
              {"tracks", Json::array()}}},
            {"init", "/api/v2/sessions/" + id + "/media/init"},
            {"segment_template", "/api/v2/sessions/" + id + "/media/segments/{index}"}};
}
ClientConfig config(int port, const std::filesystem::path &token) {
    return ClientConfig::parse({{"endpoint", "http://unresolvable.invalid:" + std::to_string(port)},
                                {"connect_address", "127.0.0.1"},
                                {"token_file", token.string()},
                                {"source_bind", "127.0.0.1"}});
}
void protocol() {
    check(random_id().size() == 32 && random_id() != random_id(),
          "capability IDs must be unpredictable");
    check(supported_dimensions(1920, 1080) && supported_dimensions(1080, 1920) &&
              !supported_dimensions(1920, 1920),
          "one portrait/landscape pixel budget");
    auto m = Manifest::parse(manifest(4.01));
    const auto edl = m.edl("http://127.0.0.1/local");
    check(edl.find("!mp4_dash,init=") != std::string::npos &&
              edl.find("length=0.016666667") != std::string::npos,
          "fractional last frame is retained");
    auto fast = manifest(4.01);
    fast["media"]["output_fps"] = 120;
    fast["media"]["source_fps"] = 60;
    const auto stream = Manifest::parse(fast);
    check(stream.rate.frames(4.01) == 482 &&
              stream.edl("local").find("length=0.016666667") != std::string::npos,
          "120 fps preserves both frames in the final partial segment");
    const auto ntsc = output_rate(120, 60000.0 / 1001);
    const double audio_cut = ntsc.time(ntsc.boundary(157, 2));
    check(before_audio_boundary(15072256.0 / 48000, audio_cut) &&
              !before_audio_boundary(15073280.0 / 48000, audio_cut) &&
              !before_audio_boundary(audio_cut, audio_cut),
          "the audio packet immediately before an NTSC seek belongs to just one segment");
    check(ntsc.frames(20.02) == 2400 && ntsc.segments(20.02, 2) == 11 &&
              ntsc.boundary(5, 2) == 1199 && ntsc.boundary(10, 2) == 2398,
          "fractional cadence rounds absolute boundaries without drift");
    check(output_rate(60, 30000.0 / 1001).numerator == 60000 &&
              output_rate(60, 25.0).denominator == 1 && output_rate(120, 60).denominator == 1,
          "only fractional sources request an NTSC cadence");
    for (const double fps : {24.0, 25.0, 30.0, 60.0, 60000.0 / 1001}) {
        for (int frame = 0; frame < 3600; ++frame) {
            const double ideal = frame / fps;
            const double millis = std::round(ideal * 1000) / 1000;
            check(source_time(millis, fps, 1.0 / 16000) == ideal,
                  "millisecond DASH timestamps must preserve original frames");
            check(source_time(millis, fps, 1.0 / 1000) == ideal,
                  "coarse time base must preserve nominal cadence");
        }
    }
    check(source_time(0.033125, 30, 1.0 / 16000) == 0.033125 &&
              source_time(0.033, 0, 1.0 / 16000) == 0.033 &&
              source_time(0.035, 30, 1.0 / 16000) == 0.035,
          "non-quantized timing and variable cadence must survive");
    const double ntsc_source = canonical_fps(24995.0 / 417);
    check(ntsc_source == 60000.0 / 1001 && consistent_rate(ntsc_source, 59.94278491, 15.031) &&
              consistent_rate(60, 60.00266383, 15.016) && !consistent_rate(60, 59.94, 15.0),
          "integer and fractional rates must tolerate short clip duration rounding");
    for (int frame = 0; frame < 901; ++frame) {
        const double ideal = frame / ntsc_source;
        const double tick = std::round(ideal * 16000) / 16000;
        const double millis = std::round(tick * 1000) / 1000;
        check(source_time(millis, ntsc_source, 1.0 / 16000) == ideal &&
                  source_time(millis, ntsc_source, 1.0 / 1000) == ideal,
              "DASH and Matroska retain every 59.94 fps original after double rounding");
    }
    for (const int first : {90, 270, 215991, 21599910}) {
        const auto stamp = [&](int frame) { return std::round(frame / ntsc_source * 1000) / 1000; };
        for (int i = 0; i <= 90; ++i)
            check(std::abs(fragment_time(stamp(first + i), stamp(first), ntsc_source, .001) -
                           i / ntsc_source) < 1e-8,
                  "rounded absolute WebM timestamps must retain original frames across GOPs");
    }
    check(std::abs(fragment_time(1.523, 1.502, ntsc_source, .001) - .021) < 1e-8,
          "off-grid variable frame timing must be preserved");
    fast["media"]["duration_seconds"] = 20.02;
    fast["media"]["segment_count"] = 11;
    fast["media"]["output_rate"] = {{"numerator", 120000}, {"denominator", 1001}};
    check(Manifest::parse(fast).edl("local").find("length=0.016683333") != std::string::npos,
          "EDL durations follow fractional video PTS");
    for (const auto fps : {0, 30, 90, 121}) {
        fast["media"]["output_fps"] = fps;
        bool rejected = false;
        try {
            Manifest::parse(fast);
        } catch (const Error &) {
            rejected = true;
        }
        check(rejected, "invalid output rate must be rejected");
    }
    for (auto bad : {Json{{"api", "http://old.example"}, {"token_file", "/test"}},
                     Json{{"endpoint", "http://valid.example"},
                          {"token_file", "/test"},
                          {"output_mode", "main"}}}) {
        bool rejected = false;
        try {
            ClientConfig::parse(bad);
        } catch (...) {
            rejected = true;
        }
        check(rejected, "configuration must reject unknown fields");
    }
    auto bad = manifest();
    bad["init"] = "https://foreign.example/private";
    bool rejected = false;
    try {
        Manifest::parse(bad);
    } catch (...) {
        rejected = true;
    }
    check(rejected, "media requests must stay on the configured API origin");
    const std::string video = "https://cdn.example/video.m4s?key=a,b;part=1";
    auto quote = [](const std::string &s) { return "%" + std::to_string(s.size()) + "%" + s; };
    const std::string dash =
        "edl://!new_stream;!no_clip;!delay_open,media_type=video;"
        "!track_meta,program_id=0;" +
        quote(video) +
        ",length=12;"
        "!new_stream;!no_clip;!delay_open,media_type=audio;https://cdn.example/a.m4s;"
        "!new_stream;!no_clip;!delay_open,media_type=audio;https://cdn.example/b.m4s";
    check(resolved_track_url(dash, {{"program-id", 0}}, "video") == video,
          "selected DASH video is exact");
    check(resolved_track_url(dash, {{"id", 2}}, "audio") == "https://cdn.example/b.m4s",
          "selected DASH audio is independent");
    const std::string original =
        "https://peer.mcdn.bilivideo.cn:8082/upgcxcode/a/42-1-30280.m4s?peer";
    const std::string backup =
        "https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/a/42-1-30280.m4s?cdn";
    auto sources = bilibili_sources(
        original,
        {{"dash",
          {{"audio",
            Json::array(
                {{{"baseUrl", original},
                  {"backupUrl",
                   Json::array({backup, "https://foreign.example/upgcxcode/a/42-1-30280.m4s",
                                "https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/a/"
                                "42-1-30216.m4s"})}}})}}}});
    check(sources == std::vector<std::string>({backup, original}),
          "audio fallback preserves the exact encoding");
}
void range() {
    TempFile file("0123456789");
    SourceServer source(file.path, "127.0.0.1");
    const auto url = source.url(), split = url.substr(0, url.find('/', 7));
    httplib::Client client(split);
    const auto r = client.Get(url.substr(split.size()), httplib::Headers{{"Range", "bytes=2-5"}});
    check(r && r->status == 206 && r->body == "2345", "source supports exact HTTP byte ranges");
    const auto denied = client.Get("/source/not-shared");
    check(denied && denied->status == 404, "source server exposes only its capability");
}
void initial_seek() {
    TempFile token(random_id() + random_id());
    std::atomic<int> first{-1};
    std::atomic<bool> unavailable{true};
    Server server;
    const auto base = "/api/v2/sessions/" + id + "/media";
    server.http.Get(base + "/init",
                    [](const auto &, auto &r) { r.set_content("header", "video/x-matroska"); });
    server.http.Get(base + R"(/segments/([0-9]+))", [&](const auto &q, auto &r) {
        int unset = -1;
        first.compare_exchange_strong(unset, std::stoi(q.matches[1].str()));
        if (q.matches[1] == "62" && unavailable) {
            r.status = 404;
            return;
        }
        r.set_content("cluster-" + q.matches[1].str(), "video/x-matroska");
    });
    server.start();
    const ApiClient api(config(server.port, token.path));
    auto value = manifest(3600);
    value["media"]["output_fps"] = 120;
    MediaProxy proxy(api, Manifest::parse(value), {});
    const auto url = proxy.url();
    const auto slash = url.find('/', 7);
    httplib::Client local(url.substr(0, slash));
    local.set_read_timeout(3);
    const auto prefix = url.substr(slash, url.rfind('/') - slash + 1) + "segments/";
    const auto current = local.Get(prefix + "60");
    check(current && current->body == "cluster-60" && first == 60,
          "opening at 120s must not first render the entire file prefix");
    const auto next = local.Get(prefix + "61");
    const auto gap = local.Get(prefix + "62");
    check(gap && gap->status == 404, "a failed prefetch reports its own source error");
    const auto beyond = local.Get(prefix + "64");
    check(beyond && beyond->body == "cluster-64", "a failed prefetch must not block a nearby seek");
    unavailable = false;
    const auto retry = local.Get(prefix + "62");
    check(retry && retry->body == "cluster-62", "the skipped chunk remains retryable");
    const auto previous = local.Get(prefix + "59");
    check(next && next->body == "cluster-61" && previous && previous->body == "cluster-59",
          "forward prefetch and backward access survive a nonzero first request");
}
void cache() {
    TempFile token(random_id() + random_id());
    Server server;
    std::atomic<int> first{0};
    const auto base = "/api/v2/sessions/" + id + "/media";
    server.http.Get(base + "/init", [](const auto &, auto &r) {
        r.set_content("stable-tracks", "video/x-matroska");
    });
    server.http.Get(base + R"(/segments/([0-9]+))", [&](const auto &q, auto &r) {
        if (q.matches[1] == "0" && ++first <= 2) {
            r.status = 503;
            r.set_content(
                Json{{"error",
                      {{"code", "source_failed"}, {"message", "temporary"}, {"retryable", true}}}}
                    .dump(),
                "application/json");
            return;
        }
        r.set_content("cluster-" + q.matches[1].str(), "video/x-matroska");
    });
    server.start();
    const ApiClient api(config(server.port, token.path));
    std::shared_ptr<MediaProxy::Cache> saved;
    for (int pass = 0; pass < 2; ++pass) {
        MediaProxy proxy(api, Manifest::parse(manifest()), {}, saved);
        const auto url = proxy.url();
        const auto slash = url.find('/', 7);
        httplib::Client local(url.substr(0, slash));
        auto path = url.substr(slash);
        path.erase(path.rfind('/') + 1);
        const auto first_chunk = local.Get(path + "segments/0");
        check(first_chunk && first_chunk->body == "cluster-0" && first == 3,
              "transient errors retry; completed bytes are reused across toggles");
        const auto far = local.Get(path + "segments/12");
        check(far && far->body == "cluster-12", "far seek cancels pending old requests");
        const auto back = local.Get(path + "segments/0");
        check(back && back->body == "cluster-0" && first == 3,
              "completed cache survives distant seeks");
        const auto invalid = local.Get(path + "segments/99");
        check(invalid && invalid->status == 404, "out-of-range chunks are rejected");
        saved = proxy.saved_cache();
    }
}
void canceled_open() {
    TempFile token(random_id() + random_id());
    Server server;
    const auto base = "/api/v2/sessions/" + id;
    std::promise<void> reading;
    std::atomic<bool> release{false};
    std::atomic<int> closed{0};
    std::atomic<int> opening_attempts{0};
    server.http.Post("/api/v2/sessions", [&](const auto &q, auto &r) {
        if (++opening_attempts == 1) {
            r.status = 429;
            r.set_content(Json{{"error",
                                {{"code", "session_limit"},
                                 {"message", "Cancellation is finishing"},
                                 {"retryable", true}}}}
                              .dump(),
                          "application/json");
            return;
        }
        const auto body = Json::parse(q.body);
        check(body.at("video").contains("urls") && !body.contains("source_url"),
              "client sends only the v2 contract");
        check(q.get_header_value("Host").starts_with("unresolvable.invalid"),
              "IP pinning preserves the Host header");
        r.status = 201;
        r.set_content(Json{{"id", id}, {"lease_seconds", 120}, {"manifest", manifest(4)}}.dump(),
                      "application/json");
    });
    server.http.Put(base + "/lease",
                    [](const auto &, auto &r) { r.set_content("{}", "application/json"); });
    server.http.Delete(base, [&](const auto &, auto &r) {
        ++closed;
        r.status = 204;
    });
    server.http.Get(base + "/media/init", [&](const auto &, auto &r) {
        reading.set_value();
        r.set_content_provider(1, "video/x-matroska", [&](size_t, size_t, httplib::DataSink &sink) {
            while (!release)
                std::this_thread::sleep_for(std::chrono::milliseconds(10));
            return sink.write("x", 1);
        });
    });
    server.start();
    auto request = std::make_unique<OpenSession>(
        config(server.port, token.path), "local",
        OpenRequest{Input{{"https://cdn.example/video"}, Json::object()}, std::nullopt, {}});
    try {
        check(reading.get_future().wait_for(std::chrono::seconds(3)) == std::future_status::ready,
              "session creation runs asynchronously");
        const auto start = Clock::now();
        request.reset();
        check(Clock::now() - start < std::chrono::seconds(2),
              "cancel interrupts a blocked initialization read");
        check(closed == 1, "RAII closes a session created before activation is canceled");
    } catch (...) {
        release = true;
        throw;
    }
    release = true;
}
void browser_open_timeout() {
    TempFile token(random_id() + random_id());
    Server server;
    server.http.Post("/api/v2/browser/sessions", [](const auto &, auto &response) {
        std::this_thread::sleep_for(std::chrono::milliseconds(5200));
        response.status = 201;
        response.set_content("{\"created\":true}", "application/json");
    });
    server.start();
    auto settings = config(server.port, token.path);
    settings.request_timeout_seconds = 10;
    const auto result =
        ApiClient(settings).request("POST", "/api/v2/browser/sessions", Json::object());
    check(result.at("created") == true,
          "browser session creation uses the configured source probe timeout");
}
void redaction() {
    const auto directory = std::filesystem::temp_directory_path() / ("modeld-log-" + random_id());
    const char *prior = std::getenv("XDG_STATE_HOME");
    const std::string saved = prior ? prior : "";
    setenv("XDG_STATE_HOME", directory.c_str(), 1);
    log_event("test", {{"token", "private_token"},
                       {"message", "Cookie: private_cookie"},
                       {"error", "https://user:private_password@cdn.example/"
                                 "private_path?key=private_query Bearer private_bearer"}});
    std::ifstream input(client_log_path());
    const std::string data{std::istreambuf_iterator<char>(input), {}};
    check(!data.empty(), "diagnostics are persisted");
    for (const auto *value : {"private_token", "private_cookie", "private_password", "private_path",
                              "private_query", "private_bearer"})
        check(data.find(value) == std::string::npos,
              "diagnostics redact credentials and media paths");
    struct stat info{};
    check(::stat(client_log_path().c_str(), &info) == 0 && (info.st_mode & 0777) == 0600,
          "diagnostics are private");
    if (prior)
        setenv("XDG_STATE_HOME", saved.c_str(), 1);
    else
        unsetenv("XDG_STATE_HOME");
    std::filesystem::remove_all(directory);
}

void fmp4_av1_levels() {
    auto box = [](std::string_view type, std::vector<uint8_t> payload, size_t prefix = 0) {
        const auto size = 8 + prefix + payload.size();
        std::vector<uint8_t> result{0, 0, 0, static_cast<uint8_t>(size)};
        result.insert(result.end(), type.begin(), type.end());
        result.resize(8 + prefix);
        result.insert(result.end(), payload.begin(), payload.end());
        return result;
    };
    for (const auto level : {9, 12, 31}) {
        auto bytes = box("av1C", {0x81, static_cast<uint8_t>(level), 0x0c, 0});
        bytes = box("av01", std::move(bytes), 78);
        bytes = box("stsd", std::move(bytes), 8);
        for (auto name : {"stbl", "minf", "mdia", "trak", "moov"})
            bytes = box(name, std::move(bytes));
        check(fmp4_av1_codec(bytes) ==
                  std::string("av01.0.") + (level < 10 ? "0" : "") + std::to_string(level) + "M.08",
              "AV1 MIME must use the encoded sequence level");
        bytes.pop_back();
        bool rejected = false;
        try {
            fmp4_av1_codec(bytes);
        } catch (const Error &) {
            rejected = true;
        }
        check(rejected, "truncated AV1 metadata is not a valid codec");
    }
}
void fmp4_recording_duration() {
    std::vector<uint8_t> init{
        0, 0, 0,    8,    'f', 't', 'y', 'p', 0, 0, 0, 52, 'm', 'o', 'o', 'v',
        0, 0, 0,    28,   'm', 'v', 'h', 'd', 0, 0, 0, 0, // Version and flags
        0, 0, 0,    0,                                    // Creation time
        0, 0, 0,    0,                                    // Modification time
        0, 0, 0xac, 0x44,                                 // Movie timescale: 44100
        0, 0, 0,    0,                                    // Duration
        0, 0, 0,    16,   'm', 'v', 'e', 'x', 0, 0, 0, 8,  't', 'r', 'e', 'x',
    };
    const auto original = init;
    auto duration = [&] {
        uint64_t ticks = 0;
        for (size_t i = 64; i < 72; ++i)
            ticks = (ticks << 8) | init.at(i);
        return ticks;
    };

    write_fmp4_recording_duration(init, 129600.25);
    check(init.size() == original.size() + 20 && init[11] == 72 && init[47] == 36,
          "fMP4 duration updates both enclosing box sizes");
    check(std::string(init.begin() + 56, init.begin() + 60) == "mehd" && init[60] == 1,
          "fMP4 metadata marks a recorded stream");
    check(duration() == 5715371025ULL, "fMP4 duration preserves a recording above 32-bit ticks");
    check(std::equal(original.begin() + 52, original.end(), init.begin() + 72),
          "fMP4 recording metadata preserves track defaults");
    write_fmp4_recording_duration(init, 5.5);
    check(init.size() == original.size() + 20 && duration() == 242550,
          "fMP4 replaces an existing duration box");
}
} // namespace
int main() {
    try {
        protocol();
        range();
        initial_seek();
        cache();
        canceled_open();
        browser_open_timeout();
        redaction();
        fmp4_av1_levels();
        fmp4_recording_duration();
        std::cout << "v2 contract, source ranges, cache and cancellation passed\n";
    } catch (const std::exception &e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}

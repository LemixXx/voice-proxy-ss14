using System.Globalization;
using VoiceProxy;

var builder = WebApplication.CreateBuilder(args);

var voiceConfig = new VoiceConfig
{
    ApiKey = builder.Configuration["Voice:ApiKey"] ?? string.Empty,
    AllowDemo = builder.Configuration.GetValue("Voice:AllowDemo", true),
    SessionTtlSeconds = Math.Max(30, builder.Configuration.GetValue("Voice:SessionTtlSeconds", 300)),
    PublicUrl = builder.Configuration["Voice:PublicUrl"] ?? string.Empty,
};

// Local Piper TTS: reads the "Tts" section (or "Voice:Tts"); env vars Tts__* / Voice__Tts__*.
string TtsValue(string key) => builder.Configuration[$"Tts:{key}"] ?? builder.Configuration[$"Voice:Tts:{key}"] ?? string.Empty;
bool TtsBool(string key, bool fallback) =>
    bool.TryParse(TtsValue(key), out var b) ? b : builder.Configuration.GetValue($"Tts:{key}", builder.Configuration.GetValue($"Voice:Tts:{key}", fallback));
int TtsInt(string key, int fallback) =>
    int.TryParse(TtsValue(key), out var i) ? i : fallback;
double TtsDouble(string key, double fallback) =>
    double.TryParse(TtsValue(key), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) ? d : fallback;

var ttsConfig = new TtsConfig
{
    Enabled = TtsBool("Enabled", true),
    PiperPath = TtsValue("PiperPath"),
    ModelPath = TtsValue("ModelPath"),
    VoicesDir = TtsValue("VoicesDir"),
    CacheDir = TtsValue("CacheDir"),
    DefaultVoice = string.IsNullOrWhiteSpace(TtsValue("DefaultVoice")) ? "ru" : TtsValue("DefaultVoice"),
    MaxTextLength = Math.Clamp(TtsInt("MaxTextLength", 500), 1, 100000),
    TimeoutSeconds = Math.Clamp(TtsInt("TimeoutSeconds", 20), 1, 300),
    MaxConcurrent = Math.Clamp(TtsInt("MaxConcurrent", 2), 1, 16),
    NoiseScale = Math.Clamp(TtsDouble("NoiseScale", 0.5), 0, 2),
    LengthScale = Math.Clamp(TtsDouble("LengthScale", 1.05), 0, 2),
    NoiseW = Math.Clamp(TtsDouble("NoiseW", 0.7), 0, 2),
    TargetPeak = Math.Clamp(TtsDouble("TargetPeak", 0.90), 0, 0.99),
    ContentRoot = builder.Environment.ContentRootPath,
};
var ttsService = new TtsService(ttsConfig);

var app = builder.Build();
var hub = new VoiceHub(voiceConfig);

app.UseWebSockets(new WebSocketOptions
{
    KeepAliveInterval = TimeSpan.FromSeconds(20),
});

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapGet("/healthz", () => Results.Json(new
{
    ok = true,
    sessions = hub.Count,
    transmitting = hub.TransmittingCount,
    gameApi = !string.IsNullOrEmpty(voiceConfig.ApiKey),
    demo = voiceConfig.AllowDemo,
    ttsEnabled = ttsConfig.Enabled,
    ttsAvailable = ttsConfig.Available,
}));

app.MapVoiceApi(hub, voiceConfig);
app.MapTtsApi(voiceConfig, ttsConfig, ttsService);

app.Map("/ws", async context =>
{
    if (!context.WebSockets.IsWebSocketRequest)
    {
        context.Response.StatusCode = StatusCodes.Status400BadRequest;
        return;
    }

    using var socket = await context.WebSockets.AcceptWebSocketAsync();
    await hub.HandleAsync(context, socket, context.RequestAborted);
});

// Game sessions whose voice page never connected are dropped after SessionTtlSeconds.
_ = Task.Run(async () =>
{
    using var timer = new PeriodicTimer(TimeSpan.FromSeconds(15));
    try
    {
        while (await timer.WaitForNextTickAsync(app.Lifetime.ApplicationStopping))
        {
            try
            {
                var expired = hub.CleanupExpired();
                if (expired > 0)
                    Console.WriteLine($"[voice] expired {expired} pending session(s)");
            }
            catch (Exception error)
            {
                Console.WriteLine($"[voice] session cleanup failed: {error.Message}");
            }
        }
    }
    catch (OperationCanceledException)
    {
    }
});

Console.WriteLine($"[voice] game API: {(string.IsNullOrEmpty(voiceConfig.ApiKey) ? "disabled (set Voice:ApiKey / Voice__ApiKey)" : "enabled")}, demo polygon: {voiceConfig.AllowDemo}, public URL: {(string.IsNullOrEmpty(voiceConfig.PublicUrl) ? "(from request)" : voiceConfig.PublicUrl)}");
Console.WriteLine($"[voice] local TTS (Piper): {(ttsConfig.Available ? "ready" : ttsConfig.Enabled ? $"unavailable (piper={ttsConfig.PiperInstalled}, voice={ttsConfig.VoiceInstalled}; run scripts/setup-tts)" : "disabled")}");

app.Run();

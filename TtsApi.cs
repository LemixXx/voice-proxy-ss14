namespace VoiceProxy;

/// <summary>
/// Request body for POST /api/v1/tts. "voice" is "ru" (default model), a short name
/// ("irina"/"ruslan"/"dmitri") or a full model stem. "format": "wav" (default) or "pcm"
/// (raw 16-bit mono). "sampleRate" optionally resamples (e.g. 16000 for the voice frames).
/// Latin/non-Russian text is accepted; it is pronounced with the Russian voice.
/// </summary>
public sealed record TtsRequest(string? Text, string? Voice = null, string? Format = null, int? SampleRate = null);

/// <summary>
/// Local Piper TTS HTTP API for the game server. POST /api/v1/tts requires the same
/// X-Api-Key as the voice API; GET /api/v1/tts/status (alias /tts/healthz) is open and
/// reports readiness without exposing filesystem paths.
/// </summary>
public static class TtsApi
{
    public static void MapTtsApi(this WebApplication app, VoiceConfig voiceConfig, TtsConfig ttsConfig, TtsService service)
    {
        app.MapPost("/api/v1/tts", async Task<IResult> (HttpContext http, TtsRequest req) =>
        {
            if (VoiceApi.AuthError(http, voiceConfig) is { } err)
                return err;

            var text = (req.Text ?? string.Empty).Trim();
            if (text.Length == 0)
                return Results.BadRequest(new { error = "text_required" });
            if (text.Length > ttsConfig.MaxTextLength)
                return Results.BadRequest(new { error = "text_too_long", maxLength = ttsConfig.MaxTextLength });

            var format = string.IsNullOrWhiteSpace(req.Format) ? "wav" : req.Format.Trim().ToLowerInvariant();
            if (format is not ("wav" or "pcm"))
                return Results.BadRequest(new { error = "unsupported_format", formats = new[] { "wav", "pcm" } });

            if (req.SampleRate is int rate && (rate < 8000 || rate > 48000))
                return Results.BadRequest(new { error = "invalid_sample_rate" });

            if (!ttsConfig.Enabled)
                return Results.Json(new { error = "tts_disabled" }, statusCode: StatusCodes.Status503ServiceUnavailable);

            var voice = ttsConfig.ResolveVoice(req.Voice);
            if (voice == null)
            {
                var installed = ttsConfig.ListVoices();
                if (installed.Count == 0)
                {
                    return Results.Json(new
                    {
                        error = "tts_not_installed",
                        detail = "No Piper voice model found. Run scripts/setup-tts.ps1 (or .sh) or set Tts:ModelPath.",
                    }, statusCode: StatusCodes.Status503ServiceUnavailable);
                }
                return Results.BadRequest(new
                {
                    error = "unknown_voice",
                    voices = installed.Select(v => v.Name).ToArray(),
                });
            }

            try
            {
                var result = await service.SynthesizeAsync(text, voice, format, req.SampleRate, http.RequestAborted);
                http.Response.Headers["X-Tts-Sample-Rate"] = result.SampleRate.ToString();
                http.Response.Headers["X-Tts-Voice"] = result.VoiceName;
                http.Response.Headers["X-Tts-Cache"] = result.FromCache ? "hit" : "miss";
                return Results.Bytes(result.Bytes, result.ContentType);
            }
            catch (TtsNotAvailableException ex)
            {
                return Results.Json(new { error = ex.Error, detail = ex.Message }, statusCode: StatusCodes.Status503ServiceUnavailable);
            }
            catch (TtsBusyException)
            {
                return Results.Json(new { error = "tts_busy" }, statusCode: StatusCodes.Status503ServiceUnavailable);
            }
            catch (TtsTimeoutException)
            {
                return Results.Json(new { error = "tts_timeout" }, statusCode: StatusCodes.Status504GatewayTimeout);
            }
            catch (TtsFailedException ex)
            {
                return Results.Json(new { error = "tts_failed", detail = ex.Detail }, statusCode: StatusCodes.Status502BadGateway);
            }
            catch (OperationCanceledException) when (http.RequestAborted.IsCancellationRequested)
            {
                return Results.StatusCode(StatusCodes.Status400BadRequest);
            }
        });

        IResult Status() => Results.Json(StatusView(ttsConfig));

        app.MapGet("/api/v1/tts/status", Status);
        app.MapGet("/api/v1/tts/healthz", Status);
    }

    private static object StatusView(TtsConfig config)
    {
        var voices = config.ListVoices();
        var piper = config.PiperInstalled;
        var voiceInstalled = voices.Count > 0;
        return new
        {
            enabled = config.Enabled,
            available = config.Enabled && piper && voiceInstalled,
            piperInstalled = piper,
            voiceInstalled,
            defaultVoice = voices.FirstOrDefault(v => v.IsDefault)?.Name ?? config.DefaultVoice,
            voices = voices.Select(v => new
            {
                name = v.Name,
                shortName = v.ShortName,
                quality = v.Quality,
                sampleRate = v.SampleRate,
                isDefault = v.IsDefault,
            }).ToArray(),
            maxTextLength = config.MaxTextLength,
            maxConcurrent = config.MaxConcurrent,
            timeoutSeconds = config.TimeoutSeconds,
            formats = new[] { "wav", "pcm" },
        };
    }
}

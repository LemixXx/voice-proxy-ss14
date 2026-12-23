using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace VoiceProxy;

public sealed record CreateVoiceSessionRequest(
    string? SessionId,
    string? Name,
    string? Zone,
    double? X,
    double? Y,
    int? Mode,
    bool? CanSpeak,
    int[]? Ranges = null,
    double? Volume = null);

public sealed record UpdateVoiceStateRequest(
    string? Name,
    string? Zone,
    double? X,
    double? Y,
    int? Mode,
    bool? Ptt,
    bool? CanSpeak,
    int[]? Ranges = null,
    double? Volume = null,
    string[]? Channels = null,
    // Non-nullable JsonElement distinguishes an absent field (ValueKind.Undefined, no change,
    // PATCH semantics) from an explicit JSON null (ValueKind.Null, clear -> proximity).
    // A nullable JsonElement? would collapse JSON null into C# null and lose that distinction.
    JsonElement TxChannel = default);

/// <summary>
/// HTTP API for the game server (SS14). Every request must carry the shared key in the X-Api-Key
/// header. The API is disabled (503) while Voice:ApiKey is empty.
/// </summary>
public static partial class VoiceApi
{
    [GeneratedRegex(@"^[A-Za-z0-9_\-]{1,64}$")]
    private static partial Regex SessionIdRegex();

    [GeneratedRegex(@"^[A-Za-z0-9_\-:.]{1,96}$")]
    private static partial Regex ZoneRegex();

    public static void MapVoiceApi(this WebApplication app, VoiceHub hub, VoiceConfig config)
    {
        var group = app.MapGroup("/api/v1/voice");

        // Create (or refresh) a player's voice session. The game server calls this when a player
        // spawns / enters the game, then opens the returned voiceUrl in the player's browser.
        group.MapPost("/sessions", IResult (HttpContext http, CreateVoiceSessionRequest req) =>
        {
            if (AuthError(http, config) is { } err)
                return err;

            var name = VoiceHub.SanitizeName(req.Name);
            if (string.IsNullOrWhiteSpace(name))
                return Results.BadRequest(new { error = "name_required" });

            var zone = string.IsNullOrWhiteSpace(req.Zone) ? "default" : req.Zone.Trim();
            if (!ZoneRegex().IsMatch(zone))
                return Results.BadRequest(new { error = "invalid_zone" });

            string? sessionId = null;
            if (!string.IsNullOrEmpty(req.SessionId))
            {
                if (!SessionIdRegex().IsMatch(req.SessionId))
                    return Results.BadRequest(new { error = "invalid_session_id" });
                sessionId = req.SessionId;
            }

            var x = req.X ?? 0;
            var y = req.Y ?? 0;
            if (!double.IsFinite(x) || !double.IsFinite(y))
                return Results.BadRequest(new { error = "invalid_position" });

            var mode = req.Mode ?? 1;
            if (mode < 0 || mode >= hub.ModeCount)
                return Results.BadRequest(new { error = "invalid_mode" });

            if (!config.IsRangesValid(req.Ranges))
                return Results.BadRequest(new { error = "invalid_ranges" });

            if (req.Volume is double volume && (!double.IsFinite(volume) || volume < 0 || volume > 1))
                return Results.BadRequest(new { error = "invalid_volume" });

            SessionInfo info;
            try
            {
                info = hub.CreateOrUpdateSession(sessionId, name, zone, x, y, mode, req.CanSpeak ?? true, req.Ranges, req.Volume);
            }
            catch (ArgumentException)
            {
                return Results.Conflict(new { error = "session_id_conflict" });
            }

            var baseUrl = string.IsNullOrEmpty(config.PublicUrl)
                ? $"{http.Request.Scheme}://{http.Request.Host}"
                : config.PublicUrl.TrimEnd('/');
            var voiceUrl = $"{baseUrl}/?token={Uri.EscapeDataString(info.Token)}";

            return Results.Json(new
            {
                sessionId = info.Id,
                token = info.Token,
                slot = (int)info.Slot,
                voiceUrl,
                created = info.Created,
                connected = info.Connected,
            });
        });

        // Push state from the game server: position (tiles), zone (map/area), mode, PTT, etc.
        // Only the fields present in the JSON body are changed.
        group.MapPost("/sessions/{id}/state", IResult (HttpContext http, string id, UpdateVoiceStateRequest req) =>
        {
            if (AuthError(http, config) is { } err)
                return err;

            string? name = null;
            if (req.Name != null)
            {
                name = VoiceHub.SanitizeName(req.Name);
                if (string.IsNullOrWhiteSpace(name))
                    return Results.BadRequest(new { error = "name_required" });
            }

            string? zone = null;
            if (req.Zone != null)
            {
                zone = req.Zone.Trim();
                if (!ZoneRegex().IsMatch(zone))
                    return Results.BadRequest(new { error = "invalid_zone" });
            }

            if (req.X is double x && !double.IsFinite(x))
                return Results.BadRequest(new { error = "invalid_position" });
            if (req.Y is double y && !double.IsFinite(y))
                return Results.BadRequest(new { error = "invalid_position" });

            if (req.Mode is int mode && (mode < 0 || mode >= hub.ModeCount))
                return Results.BadRequest(new { error = "invalid_mode" });

            if (!config.IsRangesValid(req.Ranges))
                return Results.BadRequest(new { error = "invalid_ranges" });

            if (req.Volume is double volume && (!double.IsFinite(volume) || volume < 0 || volume > 1))
                return Results.BadRequest(new { error = "invalid_volume" });

            string[]? channels = null;
            if (req.Channels != null && !TryNormalizeChannels(req.Channels, out channels))
                return Results.BadRequest(new { error = "invalid_channels" });

            var hasTxChannel = req.TxChannel.ValueKind != JsonValueKind.Undefined;
            string? txChannel = null;
            if (hasTxChannel && !TryNormalizeTxChannel(req.TxChannel, out txChannel))
                return Results.BadRequest(new { error = "invalid_tx_channel" });

            var update = new VoiceStateUpdate
            {
                Name = name,
                Zone = zone,
                X = req.X,
                Y = req.Y,
                Mode = req.Mode,
                Ptt = req.Ptt,
                CanSpeak = req.CanSpeak,
                Ranges = req.Ranges,
                Volume = req.Volume,
                Channels = channels,
                TxChannel = txChannel,
                HasTxChannel = hasTxChannel,
            };

            if (!hub.UpdateSessionState(id, update))
                return Results.NotFound(new { error = "session_not_found" });

            var view = hub.GetSession(id);
            return view == null
                ? Results.NotFound(new { error = "session_not_found" })
                : Results.Json(view);
        });

        // Kick a player from voice (disconnect, ghost, mute-by-server, round cleanup...).
        group.MapDelete("/sessions/{id}", IResult (HttpContext http, string id) =>
        {
            if (AuthError(http, config) is { } err)
                return err;

            return hub.RemoveSession(id)
                ? Results.NoContent()
                : Results.NotFound(new { error = "session_not_found" });
        });

        // All game sessions with their current state, including the microphone level reported by the
        // page (voiceLevel, 0..1). The game server polls this a few times per second for the
        // speaking indicator; this is one cheap request regardless of the player count.
        group.MapGet("/sessions", IResult (HttpContext http) =>
        {
            if (AuthError(http, config) is { } err)
                return err;

            return Results.Json(hub.GetSessions());
        });

        group.MapGet("/sessions/{id}", IResult (HttpContext http, string id) =>
        {
            if (AuthError(http, config) is { } err)
                return err;

            var view = hub.GetSession(id);
            return view == null
                ? Results.NotFound(new { error = "session_not_found" })
                : Results.Json(view);
        });
    }

    internal static IResult? AuthError(HttpContext http, VoiceConfig config)
    {
        if (string.IsNullOrEmpty(config.ApiKey))
            return Results.Json(new { error = "game_api_disabled" }, statusCode: StatusCodes.Status503ServiceUnavailable);

        var provided = http.Request.Headers["X-Api-Key"].ToString();
        if (!FixedEquals(provided, config.ApiKey))
            return Results.Json(new { error = "unauthorized" }, statusCode: StatusCodes.Status401Unauthorized);

        return null;
    }

    /// <summary>
    /// Normalizes the radio channel membership list: trims keys, drops duplicates (ordinal),
    /// rejects empty/overlong keys and more than 2 unique channels.
    /// An empty result is valid and means "leave all channels".
    /// </summary>
    private static bool TryNormalizeChannels(string[] input, out string[]? normalized)
    {
        normalized = null;
        var result = new List<string>(input.Length);
        foreach (var raw in input)
        {
            if (raw == null)
                return false;
            var key = raw.Trim();
            if (key.Length == 0 || key.Length > 64)
                return false;
            if (!result.Contains(key, StringComparer.Ordinal))
                result.Add(key);
        }

        if (result.Count > 2)
            return false;

        normalized = result.ToArray();
        return true;
    }

    /// <summary>
    /// Parses an explicit txChannel value: JSON null clears the channel (proximity),
    /// a string must be a trimmed non-empty key of at most 64 chars; anything else is invalid.
    /// </summary>
    private static bool TryNormalizeTxChannel(JsonElement element, out string? txChannel)
    {
        txChannel = null;
        if (element.ValueKind == JsonValueKind.Null)
            return true;
        if (element.ValueKind != JsonValueKind.String)
            return false;

        var key = element.GetString()?.Trim();
        if (string.IsNullOrEmpty(key) || key.Length > 64)
            return false;

        txChannel = key;
        return true;
    }

    private static bool FixedEquals(string a, string b)
    {
        var ab = Encoding.UTF8.GetBytes(a);
        var bb = Encoding.UTF8.GetBytes(b);
        return ab.Length == bb.Length && CryptographicOperations.FixedTimeEquals(ab, bb);
    }
}

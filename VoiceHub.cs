using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace VoiceProxy;

public sealed record SessionInfo(string Id, string Token, ushort Slot, bool Created, bool Connected);

public sealed record VoiceSessionView(
    string Id,
    string Name,
    string Zone,
    double X,
    double Y,
    int Mode,
    bool Transmitting,
    bool CanSpeak,
    bool Connected,
    int Slot,
    int[] Ranges,
    double Volume,
    double VoiceLevel,
    string[] Channels,
    string? TxChannel);

/// <summary>Partial state update pushed by the game server.</summary>
public sealed class VoiceStateUpdate
{
    public string? Name { get; init; }
    public string? Zone { get; init; }
    public double? X { get; init; }
    public double? Y { get; init; }
    public int? Mode { get; init; }
    public bool? Ptt { get; init; }
    public bool? CanSpeak { get; init; }

    /// <summary>Per-mode hearing radii in tiles: [quiet, normal, loud].</summary>
    public int[]? Ranges { get; init; }

    /// <summary>Playback volume of other players set in the game settings, 0..1.</summary>
    public double? Volume { get; init; }

    /// <summary>
    /// Radio channels the player is a member of (max 2 unique keys).
    /// Null = field absent, do not change; empty array = leave all channels.
    /// </summary>
    public string[]? Channels { get; init; }

    /// <summary>
    /// Channel the player is currently transmitting on; null = proximity.
    /// Only applied when <see cref="HasTxChannel"/> is true (explicit null clears the radio channel).
    /// </summary>
    public string? TxChannel { get; init; }

    /// <summary>True when the txChannel field was present in the request (even as explicit null).</summary>
    public bool HasTxChannel { get; init; }
}

/// <summary>
/// Game-agnostic voice hub for the proximity prototype.
///
/// Two ways in:
///  - Game sessions (production): the game server calls the HTTP API (see VoiceApi) with a shared
///    key to create a session and receives a secret token + voice URL. The browser page connects to
///    /ws?token=...; position, zone, mode and push-to-talk are authoritative on the game server.
///  - Demo sessions (local polygon): /ws?name=... without a token, coordinates come from the page.
///
/// In both cases the browser sends 16 kHz mono PCM frames only while PTT is held, and the hub relays
/// a frame only to sessions in the same zone that are inside the speaker's current audible range.
/// </summary>
public sealed class VoiceHub
{
    public const string DemoZone = "demo";
    private const double CoordLimit = 100000;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly VoiceConfig _config;
    private readonly object _gate = new();
    private readonly Dictionary<string, VoiceSession> _sessions = new(StringComparer.Ordinal);
    private ushort _nextSlot = 1;

    // Presence broadcasts are coalesced to at most ~4/s (leading edge immediate, bursts
    // collapse into one trailing flush). Position heartbeats from the game server arrive
    // far more often; relaying every one would serialize JSON and contend with the 20 ms
    // audio path. Connect/disconnect/remove still broadcast immediately (see BroadcastPresenceNowAsync).
    private static readonly TimeSpan PresenceMinInterval = TimeSpan.FromMilliseconds(250);
    private readonly object _presenceGate = new();
    private long _lastPresenceTicks;
    private bool _presenceFlushScheduled;

    public VoiceHub(VoiceConfig config)
    {
        _config = config;
    }

    public int ModeCount => _config.Modes.Count;

    public int Count
    {
        get { lock (_gate) return _sessions.Values.Count(s => s.HasSockets); }
    }

    public int TransmittingCount
    {
        get { lock (_gate) return _sessions.Values.Count(s => s.Capture != null && s.Transmitting); }
    }

    // ------------------------------------------------------------------ game API surface

    public SessionInfo CreateOrUpdateSession(
        string? requestedId,
        string name,
        string zone,
        double x,
        double y,
        int mode,
        bool canSpeak,
        int[]? ranges = null,
        double? volume = null)
    {
        SessionInfo info;
        VoiceSession session;
        var created = false;
        var announce = false;

        lock (_gate)
        {
            if (requestedId != null && _sessions.TryGetValue(requestedId, out var existing))
            {
                if (existing.IsDemo)
                    throw new ArgumentException("Session id is reserved.");

                session = existing;
                session.Name = name;
                session.Zone = zone;
                session.X = ClampCoord(x);
                session.Y = ClampCoord(y);
                session.Mode = Math.Clamp(mode, 0, _config.Modes.Count - 1);
                session.CanSpeak = canSpeak;
                if (!canSpeak)
                {
                    session.Transmitting = false;
                    session.VoiceLevel = 0;
                }
                if (ranges != null)
                    session.Ranges = _config.ClampRanges(ranges);
                if (volume is double requestedVolume && double.IsFinite(requestedVolume))
                    session.Volume = Math.Round(Math.Clamp(requestedVolume, 0.0, 1.0), 3);

                // A page that never connected gets a fresh link; a connected page keeps its token
                // so the game server can simply re-issue the same URL.
                // "Connected" means the capture/combined socket (the browser page with the mic).
                if (session.Capture == null)
                {
                    session.Token = NewToken();
                    session.CreatedAt = DateTime.UtcNow;
                }

                announce = session.HasSockets;
                info = new SessionInfo(session.Id, session.Token, session.Slot, false, session.Capture != null);
            }
            else
            {
                var id = requestedId ?? NewSessionIdLocked();
                session = new VoiceSession
                {
                    Id = id,
                    Slot = AllocateSlotLocked(),
                    Token = NewToken(),
                    IsDemo = false,
                    Name = name,
                    Zone = zone,
                    X = ClampCoord(x),
                    Y = ClampCoord(y),
                    Mode = Math.Clamp(mode, 0, _config.Modes.Count - 1),
                    CanSpeak = canSpeak,
                    Ranges = ranges != null ? _config.ClampRanges(ranges) : _config.DefaultRanges(),
                    Volume = volume is double requestedVolume && double.IsFinite(requestedVolume)
                        ? Math.Round(Math.Clamp(requestedVolume, 0.0, 1.0), 3)
                        : 1.0,
                    CreatedAt = DateTime.UtcNow,
                };
                _sessions[id] = session;
                created = true;
                info = new SessionInfo(id, session.Token, session.Slot, true, false);
            }
        }

        if (announce)
            SchedulePresenceBroadcast();

        return info with { Created = created };
    }

    public bool UpdateSessionState(string id, VoiceStateUpdate update)
    {
        var announce = false;

        lock (_gate)
        {
            if (!_sessions.TryGetValue(id, out var session) || session.IsDemo)
                return false;

            if (update.Name != null && session.Name != update.Name)
            {
                session.Name = update.Name;
                announce = true;
            }

            if (update.Zone != null && session.Zone != update.Zone)
            {
                session.Zone = update.Zone;
                announce = true;
            }

            if (update.X is double x && double.IsFinite(x) && Math.Abs(session.X - ClampCoord(x)) > 1e-9)
            {
                session.X = ClampCoord(x);
                announce = true;
            }

            if (update.Y is double y && double.IsFinite(y) && Math.Abs(session.Y - ClampCoord(y)) > 1e-9)
            {
                session.Y = ClampCoord(y);
                announce = true;
            }

            if (update.Mode is int mode)
            {
                var next = Math.Clamp(mode, 0, _config.Modes.Count - 1);
                if (session.Mode != next)
                {
                    session.Mode = next;
                    announce = true;
                }
            }

            if (update.Ranges is { } ranges)
            {
                var nextRanges = _config.ClampRanges(ranges);
                if (!session.Ranges.AsSpan().SequenceEqual(nextRanges))
                {
                    session.Ranges = nextRanges;
                    announce = true;
                }
            }

            if (update.Volume is double volume && double.IsFinite(volume))
            {
                var nextVolume = Math.Round(Math.Clamp(volume, 0.0, 1.0), 3);
                if (Math.Abs(session.Volume - nextVolume) > 1e-6)
                {
                    session.Volume = nextVolume;
                    announce = true;
                }
            }

            if (update.CanSpeak is bool canSpeak && session.CanSpeak != canSpeak)
            {
                session.CanSpeak = canSpeak;
                if (!canSpeak)
                {
                    session.Transmitting = false;
                    session.VoiceLevel = 0;
                }
                announce = true;
            }

            if (update.Channels is { } channels)
            {
                // Field present: empty array leaves all channels. Absent (null) leaves membership untouched.
                if (!session.Channels.AsSpan().SequenceEqual(channels))
                {
                    session.Channels = channels.ToArray();
                    announce = true;
                }
            }

            if (update.HasTxChannel && session.TxChannel != update.TxChannel)
            {
                // Explicit txChannel (string or null) only; absent field leaves the current channel alone,
                // so position/heartbeat updates without txChannel do not break an ongoing radio transmission.
                session.TxChannel = update.TxChannel;
                announce = true;
            }

            if (update.Ptt is bool ptt)
            {
                var next = ptt && session.CanSpeak;
                if (session.Transmitting != next)
                {
                    session.Transmitting = next;
                    if (!next)
                        session.VoiceLevel = 0;
                    announce = true;
                }
            }

            announce &= session.HasSockets;
        }

        if (announce)
            SchedulePresenceBroadcast();

        return true;
    }

    public bool RemoveSession(string id)
    {
        SocketHandle? captureHandle = null;
        SocketHandle? listenHandle = null;

        lock (_gate)
        {
            if (!_sessions.TryGetValue(id, out var session) || session.IsDemo)
                return false;

            _sessions.Remove(id);
            captureHandle = session.Capture;
            listenHandle = session.Listen;
            session.Capture = null;
            session.Listen = null;
            session.CaptureCombined = false;
            session.Transmitting = false;
            session.VoiceLevel = 0;
        }

        captureHandle?.Close();
        listenHandle?.Close();
        if (captureHandle != null)
            CloseQuietly(captureHandle.Socket, 4003, "session_removed");
        if (listenHandle != null)
            CloseQuietly(listenHandle.Socket, 4003, "session_removed");

        _ = BroadcastPresenceNowAsync();
        Console.WriteLine($"[voice] - {id} (removed by game server) total={Count}");
        return true;
    }

    public VoiceSessionView? GetSession(string id)
    {
        lock (_gate)
        {
            if (!_sessions.TryGetValue(id, out var s) || s.IsDemo)
                return null;

            return ToView(s);
        }
    }

    /// <summary>All game sessions (used by the game server to poll voice activity levels).</summary>
    public List<VoiceSessionView> GetSessions()
    {
        lock (_gate)
        {
            return _sessions.Values
                .Where(s => !s.IsDemo)
                .OrderBy(s => s.Slot)
                .Select(ToView)
                .ToList();
        }
    }

    private static VoiceSessionView ToView(VoiceSession s) => new(
        s.Id, s.Name, s.Zone, s.X, s.Y, s.Mode, s.Transmitting, s.CanSpeak, s.Capture != null, s.Slot,
        s.Ranges.ToArray(), s.Volume, s.VoiceLevel, s.Channels.ToArray(), s.TxChannel);

    /// <summary>Drops game sessions that were created but whose voice page never connected in time.</summary>
    public int CleanupExpired()
    {
        var removed = 0;
        lock (_gate)
        {
            var cutoff = DateTime.UtcNow.AddSeconds(-_config.SessionTtlSeconds);
            foreach (var s in _sessions.Values.ToList())
            {
                if (!s.IsDemo && !s.HasSockets && s.CreatedAt < cutoff)
                {
                    _sessions.Remove(s.Id);
                    removed++;
                }
            }
        }

        return removed;
    }

    // ------------------------------------------------------------------ websocket handling

    public async Task HandleAsync(HttpContext context, WebSocket socket, CancellationToken ct)
    {
        var query = context.Request.Query;
        var token = query["token"].ToString();
        var role = SocketRole.Combined;

        VoiceSession? session;
        SocketHandle? replacedHandle = null;
        string? reject = null;
        var rejectCode = 4001;

        if (!string.IsNullOrEmpty(token))
        {
            var roleParam = query["role"].ToString();
            if (string.Equals(roleParam, "capture", StringComparison.OrdinalIgnoreCase))
                role = SocketRole.Capture;
            else if (string.Equals(roleParam, "listen", StringComparison.OrdinalIgnoreCase))
                role = SocketRole.Listen;
            else if (roleParam.Length == 0 || string.Equals(roleParam, "combined", StringComparison.OrdinalIgnoreCase))
                role = SocketRole.Combined;
            else
                role = (SocketRole)(-1);

            lock (_gate)
            {
                session = role == (SocketRole)(-1) ? null : FindByTokenLocked(token);
                if (role == (SocketRole)(-1))
                {
                    reject = "invalid_role";
                    rejectCode = 1008;
                }
                else if (session == null)
                {
                    reject = "invalid_token";
                }
                else if (role == SocketRole.Listen)
                {
                    // A listen socket replaces only the previous listen socket; capture/combined is untouched.
                    var handle = new SocketHandle(socket);
                    replacedHandle = session.Listen;
                    session.Listen = handle;
                }
                else
                {
                    // Capture or legacy combined: replaces only the previous capture/combined socket.
                    // Listen-only socket (if any) stays connected.
                    var handle = new SocketHandle(socket);
                    replacedHandle = session.Capture;
                    session.Capture = handle;
                    session.CaptureCombined = role == SocketRole.Combined;
                    session.Transmitting = false;
                    session.VoiceLevel = 0;
                }
            }
        }
        else if (!_config.AllowDemo)
        {
            session = null;
            reject = "demo_disabled";
            rejectCode = 4002;
        }
        else
        {
            role = SocketRole.Combined;
            session = CreateDemoSession(context, socket);
        }

        if (reject != null || session == null)
        {
            await SendRawAsync(socket, JsonSerializer.Serialize(new { type = "error", code = reject ?? "rejected" }, JsonOptions), WebSocketMessageType.Text);
            // Must complete before HandleAsync returns: the caller disposes the socket right after.
            await CloseOutputQuietlyAsync(socket, rejectCode, reject ?? "rejected");
            return;
        }

        if (replacedHandle != null)
        {
            replacedHandle.Close();
            CloseQuietly(replacedHandle.Socket, 4004, "replaced");
        }

        Console.WriteLine($"[voice] + {session.Name} id={session.Id} slot={session.Slot} zone={session.Zone} role={RoleName(role)} demo={session.IsDemo} total={Count}");

        await session.SendTextToAsync(socket, BuildWelcome(session, role));
        await BroadcastPresenceNowAsync();

        var buffer = new byte[8192];
        try
        {
            while (socket.State == WebSocketState.Open && !ct.IsCancellationRequested)
            {
                using var ms = new MemoryStream();
                WebSocketReceiveResult result;
                do
                {
                    result = await socket.ReceiveAsync(new ArraySegment<byte>(buffer), ct);
                    if (result.MessageType == WebSocketMessageType.Close)
                        return;

                    if (result.Count > 0)
                        ms.Write(buffer, 0, result.Count);

                    if (ms.Length > 64 * 1024)
                        return;
                }
                while (!result.EndOfMessage);

                if (result.MessageType == WebSocketMessageType.Text)
                {
                    // Listen-only sockets are read-only: control messages from them are ignored.
                    if (role != SocketRole.Listen)
                        HandleText(session, socket, Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length));
                }
                else if (result.MessageType == WebSocketMessageType.Binary)
                {
                    // Listen-only sockets never send audio; capture/combined sockets do.
                    if (role != SocketRole.Listen)
                        HandleBinary(session, socket, ms.ToArray());
                }
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (WebSocketException)
        {
        }
        catch (Exception ex)
        {
            Console.WriteLine($"[voice] error {session.Name}: {ex.Message}");
        }
        finally
        {
            var detached = false;
            SocketHandle? detachedHandle = null;
            lock (_gate)
            {
                // Only detach the role socket this connection owns: a reconnect may have replaced it,
                // and a capture reconnect must not detach the listen socket (and vice versa).
                if (ReferenceEquals(session.Capture?.Socket, socket))
                {
                    detachedHandle = session.Capture;
                    session.Capture = null;
                    session.CaptureCombined = false;
                    session.Transmitting = false;
                    session.VoiceLevel = 0;
                    if (session.IsDemo)
                        _sessions.Remove(session.Id);
                    detached = true;
                }
                else if (ReferenceEquals(session.Listen?.Socket, socket))
                {
                    detachedHandle = session.Listen;
                    session.Listen = null;
                    detached = true;
                }
            }

            detachedHandle?.Close();
            CloseQuietly(socket, 1000, "bye");

            if (detached)
                await BroadcastPresenceNowAsync();

            Console.WriteLine($"[voice] - {session.Name} id={session.Id} slot={session.Slot} role={RoleName(role)} total={Count}");
        }
    }

    // Enqueue-only relay: the speaker's receive loop must never wait on a slow listener.
    // Each target socket has its own bounded send queue with drop-oldest for audio
    // (see SocketHandle), so one lagging client cannot stall voice for everyone.
    private void HandleBinary(VoiceSession session, WebSocket socket, byte[] frame)
    {
        if (frame.Length < 6 || frame.Length > 4096)
            return;
        if (((frame.Length - 4) & 1) != 0)
            return;

        var slot = (ushort)(frame[0] | (frame[1] << 8));
        if (slot != session.Slot || !session.CanSpeak)
            return;

        List<VoiceSession> targets;
        lock (_gate)
        {
            // The player may have disconnected, been replaced or removed since the frame was queued.
            if (!ReferenceEquals(session.Capture?.Socket, socket))
                return;
            if (session.IsDemo && !_sessions.ContainsKey(session.Id))
                return;
            if (!session.Transmitting)
                return;

            var sx = session.X;
            var sy = session.Y;
            var range = ActiveRange(session);
            var rangeSq = range * range;
            // Radio transmission: ptt held (Transmitting, checked above) with an explicit tx channel.
            // Routing then ignores zone and distance; proximity routing is unchanged when TxChannel is null.
            var txChannel = session.TxChannel;

            targets = new List<VoiceSession>();
            foreach (var other in _sessions.Values)
            {
                if (ReferenceEquals(other, session))
                    continue;
                // Listen sockets always receive audio; capture-only sockets never do; legacy/combined do.
                if (other.Listen == null && !(other.CaptureCombined && other.Capture != null))
                    continue;

                if (txChannel != null)
                {
                    // Radio: every listener (any zone, any distance) who is a member of the tx channel.
                    if (!other.Channels.Contains(txChannel, StringComparer.Ordinal))
                        continue;
                    targets.Add(other);
                    continue;
                }

                if (!string.Equals(other.Zone, session.Zone, StringComparison.Ordinal))
                    continue;

                var dx = other.X - sx;
                var dy = other.Y - sy;
                if (dx * dx + dy * dy <= rangeSq)
                    targets.Add(other);
            }

            if (txChannel != null && targets.Count > 0)
            {
                // Radio frames carry the 0x8000 flag bit in the slot field (LE): slot | 0x8000.
                // Session slots are 1..N, so the high bit is always free. Payload/seq are untouched.
                var radioFrame = (byte[])frame.Clone();
                var flaggedSlot = (ushort)(session.Slot | 0x8000);
                radioFrame[0] = (byte)(flaggedSlot & 0xFF);
                radioFrame[1] = (byte)(flaggedSlot >> 8);
                frame = radioFrame;
            }
        }

        if (targets.Count == 0)
            return;

        foreach (var target in targets)
            target.EnqueueBinary(frame);
    }

    private static string RoleName(SocketRole role) => role switch
    {
        SocketRole.Capture => "capture",
        SocketRole.Listen => "listen",
        SocketRole.Combined => "combined",
        _ => "unknown",
    };

    private void HandleText(VoiceSession session, WebSocket socket, string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("type", out var typeProp))
                return;

            if (typeProp.ValueKind != JsonValueKind.String)
                return;

            var changed = false;
            switch (typeProp.GetString())
            {
                case "ptt":
                    // Game sessions: push-to-talk is owned by the game server (API state).
                    // The page only displays it and must not toggle it on its own (e.g. on focus loss).
                    if (!session.IsDemo)
                        break;
                    if (root.TryGetProperty("active", out var activeProp) &&
                        activeProp.ValueKind is JsonValueKind.True or JsonValueKind.False)
                    {
                        var active = activeProp.GetBoolean();
                        lock (_gate)
                        {
                            if (!ReferenceEquals(session.Capture?.Socket, socket))
                                return;
                            if (!session.CanSpeak)
                                active = false;
                            if (session.Transmitting != active)
                            {
                                session.Transmitting = active;
                                changed = true;
                            }
                        }
                    }
                    break;

                case "voice":
                    // Microphone loudness while transmitting (0..1), sent by the page for the speaking
                    // indicator. Only accepted while the player is actually transmitting.
                    if (TryGetDouble(root, "level", out var level))
                    {
                        lock (_gate)
                        {
                            if (!ReferenceEquals(session.Capture?.Socket, socket))
                                return;
                            session.VoiceLevel = session.Transmitting && session.CanSpeak
                                ? Math.Round(Math.Clamp(level, 0.0, 1.0), 2)
                                : 0;
                        }
                    }
                    break;

                case "move":
                    if (TryGetDouble(root, "x", out var x) && TryGetDouble(root, "y", out var y))
                    {
                        var nx = Math.Round(Math.Clamp(x, 0.5, _config.Width - 0.5), 2);
                        var ny = Math.Round(Math.Clamp(y, 0.5, _config.Height - 0.5), 2);
                        lock (_gate)
                        {
                            if (!ReferenceEquals(session.Capture?.Socket, socket))
                                return;
                            // In game sessions positions are authoritative on the game server.
                            if (session.IsDemo && (Math.Abs(session.X - nx) > 0.0001 || Math.Abs(session.Y - ny) > 0.0001))
                            {
                                session.X = nx;
                                session.Y = ny;
                                changed = true;
                            }
                        }
                    }
                    break;

                case "mode":
                    if (root.TryGetProperty("mode", out var modeProp) &&
                        modeProp.TryGetInt32(out var mode) &&
                        mode >= 0 && mode < _config.Modes.Count)
                    {
                        lock (_gate)
                        {
                            if (!ReferenceEquals(session.Capture?.Socket, socket))
                                return;
                            if (session.Mode != mode)
                            {
                                session.Mode = mode;
                                changed = true;
                            }
                        }
                    }
                    break;

                case "rename":
                    if (root.TryGetProperty("name", out var nameProp) &&
                        nameProp.ValueKind == JsonValueKind.String)
                    {
                        var newName = SanitizeName(nameProp.GetString());
                        if (!string.IsNullOrEmpty(newName))
                        {
                            lock (_gate)
                            {
                                if (!ReferenceEquals(session.Capture?.Socket, socket))
                                    return;
                                if (session.IsDemo && session.Name != newName)
                                {
                                    session.Name = newName;
                                    changed = true;
                                }
                            }
                        }
                    }
                    break;
            }

            if (changed)
                SchedulePresenceBroadcast();
        }
        catch (JsonException)
        {
            // ignore malformed client messages
        }
    }

    // ------------------------------------------------------------------ sessions / helpers

    private VoiceSession CreateDemoSession(HttpContext context, WebSocket socket)
    {
        var query = context.Request.Query;
        var name = SanitizeName(query["name"].ToString());
        if (string.IsNullOrWhiteSpace(name))
            name = "ÐŸÐ¸Ð»Ð¾Ñ‚";

        var canSpeak = !IsTruthy(query["listen"].ToString());
        var mode = int.TryParse(query["mode"], out var requestedMode)
            ? Math.Clamp(requestedMode, 0, _config.Modes.Count - 1)
            : 1;

        lock (_gate)
        {
            var slot = AllocateSlotLocked();
            var (x, y) = SpawnFor(slot);
            var session = new VoiceSession
            {
                Id = "demo-" + Guid.NewGuid().ToString("N")[..10],
                Slot = slot,
                Token = string.Empty,
                IsDemo = true,
                Name = name,
                Zone = DemoZone,
                X = x,
                Y = y,
                Mode = mode,
                CanSpeak = canSpeak,
                Ranges = _config.DefaultRanges(),
                Volume = 1.0,
                CreatedAt = DateTime.UtcNow,
                Capture = new SocketHandle(socket),
                CaptureCombined = true,
            };
            _sessions[session.Id] = session;
            return session;
        }
    }

    private VoiceSession? FindByTokenLocked(string token)
    {
        var tokenBytes = Encoding.UTF8.GetBytes(token);
        foreach (var s in _sessions.Values)
        {
            if (s.IsDemo || s.Token.Length == 0)
                continue;

            var candidate = Encoding.UTF8.GetBytes(s.Token);
            if (candidate.Length == tokenBytes.Length && CryptographicOperations.FixedTimeEquals(candidate, tokenBytes))
                return s;
        }

        return null;
    }

    private ushort AllocateSlotLocked()
    {
        var used = _sessions.Values.Select(s => s.Slot).ToHashSet();
        for (var i = 0; i < ushort.MaxValue; i++)
        {
            if (_nextSlot < 1 || _nextSlot > ushort.MaxValue)
                _nextSlot = 1;

            var candidate = _nextSlot++;
            if (!used.Contains(candidate))
                return candidate;
        }

        throw new InvalidOperationException("No free voice slots.");
    }

    private string NewSessionIdLocked()
    {
        while (true)
        {
            var id = "s" + Guid.NewGuid().ToString("N")[..12];
            if (!_sessions.ContainsKey(id))
                return id;
        }
    }

    private (double X, double Y) SpawnFor(int slot)
    {
        var cx = _config.Width / 2.0;
        var cy = _config.Height / 2.0;
        if (slot <= 1)
            return (cx, cy);

        var angle = slot * 2.399963229728653; // golden angle
        var radius = Math.Min(1.5 + (slot - 1) * 0.7, Math.Min(_config.Width, _config.Height) / 2.0 - 2.0);
        var x = Math.Clamp(cx + Math.Cos(angle) * radius, 1.0, _config.Width - 1.0);
        var y = Math.Clamp(cy + Math.Sin(angle) * radius, 1.0, _config.Height - 1.0);
        return (Math.Round(x, 2), Math.Round(y, 2));
    }

    private string BuildWelcome(VoiceSession self, SocketRole role)
    {
        object selfDto;
        List<object> players;
        lock (_gate)
        {
            selfDto = PlayerDto(self);
            players = _sessions.Values
                .Where(s => s.HasSockets && string.Equals(s.Zone, self.Zone, StringComparison.Ordinal))
                .OrderBy(s => s.Slot)
                .Select(PlayerDto)
                .ToList();
        }

        return JsonSerializer.Serialize(new
        {
            type = "welcome",
            role = RoleName(role),
            gameAudio = role == SocketRole.Listen,
            self = selfDto,
            players,
            config = new
            {
                width = _config.Width,
                height = _config.Height,
                authoritative = !self.IsDemo,
                zone = self.Zone,
                modes = _config.Modes.Select(m => new
                {
                    id = m.Id,
                    key = m.Key,
                    title = m.Title,
                    range = m.Range,
                    gain = m.Gain,
                    minRange = m.MinRange,
                    maxRange = m.MaxRange,
                }).ToArray(),
            },
        }, JsonOptions);
    }

    /// <summary>
    /// Throttled presence broadcast (~4/s max): the first change in a window goes out
    /// immediately, further changes coalesce into a single trailing flush. State is
    /// re-snapshotted at flush time, so the flushed presence is never stale.
    /// </summary>
    private void SchedulePresenceBroadcast()
    {
        var broadcastNow = false;
        lock (_presenceGate)
        {
            var now = DateTime.UtcNow.Ticks;
            if (now - _lastPresenceTicks >= PresenceMinInterval.Ticks)
            {
                _lastPresenceTicks = now;
                broadcastNow = true;
            }
            else if (!_presenceFlushScheduled)
            {
                _presenceFlushScheduled = true;
                _ = Task.Run(FlushPresenceAfterDelayAsync);
            }
        }

        if (broadcastNow)
            _ = BroadcastPresenceAsync();
    }

    private async Task FlushPresenceAfterDelayAsync()
    {
        await Task.Delay(PresenceMinInterval).ConfigureAwait(false);
        lock (_presenceGate)
        {
            _presenceFlushScheduled = false;
            _lastPresenceTicks = DateTime.UtcNow.Ticks;
        }
        await BroadcastPresenceAsync().ConfigureAwait(false);
    }

    /// <summary>Immediate presence broadcast (connect/disconnect/remove); also resets the throttle window.</summary>
    private Task BroadcastPresenceNowAsync()
    {
        lock (_presenceGate)
            _lastPresenceTicks = DateTime.UtcNow.Ticks;
        return BroadcastPresenceAsync();
    }

    private Task BroadcastPresenceAsync()
    {
        // Snapshot DTO values under the gate (cheap copies), serialize outside it so JSON
        // work never blocks the audio relay's target selection under the same lock.
        var groups = new List<(List<VoiceSession> Targets, List<object> Players)>();
        lock (_gate)
        {
            var connected = _sessions.Values.Where(s => s.HasSockets).ToList();
            foreach (var group in connected.GroupBy(s => s.Zone, StringComparer.Ordinal))
            {
                var targets = group.ToList();
                var players = targets.OrderBy(s => s.Slot).Select(PlayerDto).ToList();
                groups.Add((targets, players));
            }
        }

        foreach (var (targets, players) in groups)
        {
            var json = JsonSerializer.Serialize(new { type = "presence", players }, JsonOptions);
            // Enqueue only: a slow socket drains its own queue without blocking anyone.
            foreach (var target in targets)
                target.SendTextAsync(json);
        }

        return Task.CompletedTask;
    }

    private object PlayerDto(VoiceSession s) => new
    {
        id = s.Id,
        slot = (int)s.Slot,
        name = s.Name,
        zone = s.Zone,
        x = s.X,
        y = s.Y,
        mode = s.Mode,
        transmitting = s.Transmitting,
        canSpeak = s.CanSpeak,
        // True when the capture/combined socket (browser page with mic) is connected.
        connected = s.Capture != null,
        // Active hearing radius of the current mode (tiles), the full per-mode set and the
        // player's voice volume from the game settings (used by the page for their own audio).
        range = ActiveRange(s),
        ranges = s.Ranges.ToArray(),
        volume = s.Volume,
        channels = s.Channels.ToArray(),
        txChannel = s.TxChannel,
    };

    private double ActiveRange(VoiceSession s)
    {
        var idx = Math.Clamp(s.Mode, 0, _config.Modes.Count - 1);
        return idx < s.Ranges.Length ? s.Ranges[idx] : _config.Modes[idx].Range;
    }

    private static double ClampCoord(double value) =>
        double.IsFinite(value) ? Math.Clamp(value, -CoordLimit, CoordLimit) : 0;

    private static string NewToken() =>
        Convert.ToBase64String(RandomNumberGenerator.GetBytes(24))
            .Replace('+', '-')
            .Replace('/', '_')
            .TrimEnd('=');

    private static bool TryGetDouble(JsonElement root, string name, out double value)
    {
        value = 0;
        return root.TryGetProperty(name, out var prop) &&
               prop.ValueKind == JsonValueKind.Number &&
               prop.TryGetDouble(out value) &&
               double.IsFinite(value);
    }

    private static bool IsTruthy(string? value) =>
        value is "1" || string.Equals(value, "true", StringComparison.OrdinalIgnoreCase);

    public static string SanitizeName(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return string.Empty;

        var sb = new StringBuilder();
        foreach (var ch in raw.Trim())
        {
            if (char.IsControl(ch))
                continue;

            sb.Append(ch);
            if (sb.Length >= 24)
                break;
        }

        return sb.ToString();
    }

    // Fire-and-forget: never block a request or another session's receive loop on a slow peer.
    private static void CloseQuietly(WebSocket socket, int closeCode, string reason) =>
        _ = Task.Run(() => CloseOutputQuietlyAsync(socket, closeCode, reason));

    private static async Task CloseOutputQuietlyAsync(WebSocket socket, int closeCode, string reason)
    {
        try
        {
            if (socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(1));
                await socket.CloseOutputAsync((WebSocketCloseStatus)closeCode, reason, cts.Token).ConfigureAwait(false);
            }
        }
        catch
        {
            // ignored: peer is already gone
        }
    }

    private static async Task SendRawAsync(WebSocket socket, string text, WebSocketMessageType type)
    {
        try
        {
            if (socket.State != WebSocketState.Open)
                return;
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(1));
            await socket.SendAsync(Encoding.UTF8.GetBytes(text).AsMemory(), type, endOfMessage: true, cts.Token).ConfigureAwait(false);
        }
        catch
        {
            // ignored
        }
    }
}

internal enum SocketRole
{
    Combined = 0,
    Capture = 1,
    Listen = 2,
}

/// <summary>
/// One WebSocket connection owned by a session, with its own bounded send queue and a
/// dedicated sender loop. Enqueueing never waits on the peer: a lagging listener only
/// backpressures its own queue, where the oldest queued audio frame is dropped
/// (a stale 20 ms frame is worthless; delayed live audio is what tears voice).
/// </summary>
internal sealed class SocketHandle
{
    public WebSocket Socket { get; }

    /// <summary>Max queued (not yet sending) audio frames ≈ 400 ms; older ones are dropped oldest-first.</summary>
    private const int MaxQueuedAudioFrames = 20;

    private readonly record struct PendingSend(byte[] Bytes, WebSocketMessageType Type);

    private readonly object _queueGate = new();
    private readonly Queue<PendingSend> _queue = new();
    private readonly SemaphoreSlim _signal = new(0);
    private readonly CancellationTokenSource _closeCts = new();
    private volatile bool _closed;

    public SocketHandle(WebSocket socket)
    {
        Socket = socket;
        _ = Task.Run(RunSendLoopAsync);
    }

    /// <summary>Non-blocking enqueue; drops the oldest queued audio frame when the audio backlog is full.</summary>
    public void Enqueue(byte[] bytes, WebSocketMessageType type)
    {
        if (_closed)
            return;
        lock (_queueGate)
        {
            if (type == WebSocketMessageType.Binary)
            {
                var audio = 0;
                foreach (var pending in _queue)
                {
                    if (pending.Type == WebSocketMessageType.Binary)
                        audio++;
                }
                if (audio >= MaxQueuedAudioFrames)
                    DropOldestBinaryLocked();
            }
            _queue.Enqueue(new PendingSend(bytes, type));
        }
        _signal.Release();
    }

    private void DropOldestBinaryLocked()
    {
        var rebuilt = new Queue<PendingSend>(_queue.Count);
        var dropped = false;
        foreach (var pending in _queue)
        {
            if (!dropped && pending.Type == WebSocketMessageType.Binary)
            {
                dropped = true;
                continue;
            }
            rebuilt.Enqueue(pending);
        }
        _queue.Clear();
        foreach (var pending in rebuilt)
            _queue.Enqueue(pending);
    }

    /// <summary>Stops the sender loop (socket replaced, removed or disconnected by its receive loop).</summary>
    public void Close()
    {
        if (_closed)
            return;
        _closed = true;
        try { _closeCts.Cancel(); } catch { /* already disposed/cancelled */ }
    }

    private async Task RunSendLoopAsync()
    {
        try
        {
            while (true)
            {
                await _signal.WaitAsync(_closeCts.Token).ConfigureAwait(false);

                PendingSend item;
                lock (_queueGate)
                {
                    if (_queue.Count == 0)
                        continue;
                    item = _queue.Dequeue();
                }

                if (Socket.State != WebSocketState.Open)
                    continue;

                try
                {
                    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_closeCts.Token);
                    timeout.CancelAfter(TimeSpan.FromSeconds(3));
                    await Socket.SendAsync(item.Bytes.AsMemory(), item.Type, endOfMessage: true, timeout.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    if (_closed)
                        return;
                    // Per-item timeout: drop this item, keep draining this socket only.
                }
                catch
                {
                    // Peer is gone; the receive loop detaches and closes the handle.
                }
            }
        }
        catch (OperationCanceledException)
        {
            // Closed via Close().
        }
    }
}

internal sealed class VoiceSession
{
    public required string Id { get; init; }
    public required ushort Slot { get; init; }
    public required string Token { get; set; }
    public required bool IsDemo { get; init; }
    public required string Name { get; set; }
    public required string Zone { get; set; }
    public double X { get; set; }
    public double Y { get; set; }
    public int Mode { get; set; } = 1;
    public bool Transmitting { get; set; }
    public bool CanSpeak { get; set; } = true;

    /// <summary>Player-chosen hearing radii (tiles) per mode: [quiet, normal, loud].</summary>
    public int[] Ranges { get; set; } = Array.Empty<int>();

    /// <summary>Voice playback volume from the game settings, 0..1.</summary>
    public double Volume { get; set; } = 1.0;

    /// <summary>Current microphone loudness reported by the page while transmitting, 0..1.</summary>
    public double VoiceLevel { get; set; }

    /// <summary>Radio channel keys (max 2) this player is a member of, set by the game server.</summary>
    public string[] Channels { get; set; } = Array.Empty<string>();

    /// <summary>Channel the player is transmitting on; null = proximity transmission.</summary>
    public string? TxChannel { get; set; }

    public DateTime CreatedAt { get; set; }

    /// <summary>Capture/combined socket (browser page with microphone). Null when only listening.</summary>
    public SocketHandle? Capture { get; set; }

    /// <summary>
    /// True for the legacy combined socket (receives other players' audio as well as sending its own).
    /// False for a capture-only socket (game mode: audio is played by the game client).
    /// </summary>
    public bool CaptureCombined { get; set; }

    /// <summary>Listen-only socket (game client): receives JSON and binary audio, never sends audio.</summary>
    public SocketHandle? Listen { get; set; }

    public bool HasSockets => Capture != null || Listen != null;

    /// <summary>Enqueues text to both sockets (non-blocking; each socket drains its own queue).</summary>
    public Task SendTextAsync(string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        Capture?.Enqueue(bytes, WebSocketMessageType.Text);
        Listen?.Enqueue(bytes, WebSocketMessageType.Text);
        return Task.CompletedTask;
    }

    /// <summary>Enqueues text to one specific socket (e.g. welcome; FIFO keeps it ahead of later presence).</summary>
    public Task SendTextToAsync(WebSocket socket, string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        var capture = Capture;
        if (capture != null && ReferenceEquals(capture.Socket, socket))
            capture.Enqueue(bytes, WebSocketMessageType.Text);
        else
        {
            var listen = Listen;
            if (listen != null && ReferenceEquals(listen.Socket, socket))
                listen.Enqueue(bytes, WebSocketMessageType.Text);
        }
        return Task.CompletedTask;
    }

    /// <summary>
    /// Enqueues an audio frame to sockets allowed to receive other players' audio:
    /// the listen socket always, and the capture socket only when it is a legacy combined socket.
    /// Never waits on the peer; a full queue drops its oldest audio frame instead.
    /// </summary>
    public void EnqueueBinary(byte[] bytes)
    {
        if (CaptureCombined)
            Capture?.Enqueue(bytes, WebSocketMessageType.Binary);
        Listen?.Enqueue(bytes, WebSocketMessageType.Binary);
    }
}

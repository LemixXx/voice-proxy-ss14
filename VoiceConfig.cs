namespace VoiceProxy;

/// <summary>
/// One speaking mode (quiet / normal / loud). Range is in tiles, gain is the base loudness factor.
/// MinRange/MaxRange bound the per-player hearing radius the game server may push for this mode.
/// </summary>
public sealed record VoiceMode(
    int Id,
    string Key,
    string Title,
    double Range,
    double Gain,
    double MinRange = 0,
    double MaxRange = 0);

public sealed class VoiceConfig
{
    public double Width { get; init; } = 30;
    public double Height { get; init; } = 18;

    /// <summary>Shared secret the game server sends in X-Api-Key. Empty = game API disabled.</summary>
    public string ApiKey { get; init; } = string.Empty;

    /// <summary>Allow tokenless demo sessions (?name=...) on the local polygon. Disable in production.</summary>
    public bool AllowDemo { get; init; } = true;

    /// <summary>How long a game session waits for its voice page to connect before it is dropped.</summary>
    public int SessionTtlSeconds { get; init; } = 300;

    /// <summary>Public base URL of the voice page (e.g. https://voice.example.com). Empty = derive from the request.</summary>
    public string PublicUrl { get; init; } = string.Empty;

    public IReadOnlyList<VoiceMode> Modes { get; init; } = new[]
    {
        new VoiceMode(0, "whisper", "Тихо", 3.0, 0.60, 1.0, 3.0),
        new VoiceMode(1, "normal", "Средне", 10.0, 1.00, 4.0, 10.0),
        new VoiceMode(2, "shout", "Громко", 16.0, 1.25, 10.0, 20.0),
    };

    public static VoiceConfig Default => new();

    public int ModeCount => Modes.Count;

    /// <summary>Default hearing radius (tiles) for every mode: [quiet, normal, loud].</summary>
    public int[] DefaultRanges()
    {
        var ranges = new int[Modes.Count];
        for (var i = 0; i < ranges.Length; i++)
            ranges[i] = (int)Math.Round(Modes[i].Range);
        return ranges;
    }

    public bool IsRangeValid(int mode, int range)
    {
        if (mode < 0 || mode >= Modes.Count)
            return false;
        var m = Modes[mode];
        return range >= m.MinRange && range <= m.MaxRange;
    }

    /// <summary>Checks a full [quiet, normal, loud] radius set coming from the game API.</summary>
    public bool IsRangesValid(IReadOnlyList<int>? ranges)
    {
        if (ranges == null)
            return true;
        if (ranges.Count != Modes.Count)
            return false;
        for (var i = 0; i < ranges.Count; i++)
        {
            if (!IsRangeValid(i, ranges[i]))
                return false;
        }
        return true;
    }

    /// <summary>Clamps a radius set to the configured bounds (defensive; API validates first).</summary>
    public int[] ClampRanges(IReadOnlyList<int> ranges)
    {
        var result = new int[Modes.Count];
        for (var i = 0; i < result.Length; i++)
        {
            var m = Modes[i];
            result[i] = i < ranges.Count ? (int)Math.Clamp(ranges[i], m.MinRange, m.MaxRange) : (int)Math.Round(m.Range);
        }
        return result;
    }
}

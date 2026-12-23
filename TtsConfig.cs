using System.Text.RegularExpressions;

namespace VoiceProxy;

/// <summary>One installed Piper voice model.</summary>
public sealed record TtsVoice(
    string Name,
    string ShortName,
    string Quality,
    string Path,
    bool IsDefault,
    int? SampleRate);

/// <summary>
/// Local Piper TTS configuration (appsettings section "Tts", also read from "Voice:Tts";
/// env vars: Tts__Enabled / Voice__Tts__Enabled etc.). Paths are relative to the content root
/// unless absolute. Empty PiperPath/ModelPath auto-resolve under tts/ (see scripts/setup-tts).
/// </summary>
public sealed class TtsConfig
{
    public bool Enabled { get; init; } = true;
    public string PiperPath { get; init; } = string.Empty;
    public string ModelPath { get; init; } = string.Empty;
    public string VoicesDir { get; init; } = string.Empty;
    public string CacheDir { get; init; } = string.Empty;
    public string DefaultVoice { get; init; } = "ru";
    public int MaxTextLength { get; init; } = 500;
    public int TimeoutSeconds { get; init; } = 20;
    public int MaxConcurrent { get; init; } = 2;

    // Piper synthesis tuning (0 = omit the CLI flag and use the voice model's own default).
    // Softer than the irina-medium model defaults (noise_scale 0.667 / length_scale 1.0 /
    // noise_w 0.8): less breathy/harsh generator noise, a touch slower for clearer consonants.
    public double NoiseScale { get; init; } = 0.5;
    public double LengthScale { get; init; } = 1.05;
    public double NoiseW { get; init; } = 0.7;

    /// <summary>Peak-normalization target as a fraction of full scale (0..0.99; 0 = disabled).</summary>
    public double TargetPeak { get; init; } = 0.90;

    /// <summary>Set once at startup (WebApplication content root).</summary>
    public string ContentRoot { get; set; } = AppContext.BaseDirectory;

    /// <summary>
    /// Candidate project roots for relative tts/ paths: the content root first, then the app
    /// base directory and its ancestors. This keeps the bundled binary/voices findable when the
    /// compiled exe is launched outside the project directory (content root = working directory).
    /// </summary>
    public IReadOnlyList<string> RootCandidates()
    {
        var roots = new List<string>();
        void Add(string? dir)
        {
            if (!string.IsNullOrWhiteSpace(dir) && !roots.Contains(dir))
                roots.Add(dir);
        }

        Add(ContentRoot);
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; i < 6 && dir != null; i++, dir = dir.Parent)
            Add(dir.FullName);
        return roots;
    }

    public string ResolvePath(string configured, string fallbackRelative)
    {
        var path = string.IsNullOrWhiteSpace(configured) ? fallbackRelative : configured;
        if (Path.IsPathFullyQualified(path))
            return path;
        foreach (var root in RootCandidates())
        {
            var candidate = Path.GetFullPath(Path.Combine(root, path));
            if (File.Exists(candidate) || Directory.Exists(candidate))
                return candidate;
        }
        return Path.GetFullPath(Path.Combine(ContentRoot, path));
    }

    public string VoicesDirectory => ResolvePath(VoicesDir, Path.Combine("tts", "voices"));

    public string CacheDirectory => ResolvePath(CacheDir, Path.Combine("tts", "cache"));

    /// <summary>Configured Piper binary, or the bundled copy under tts/piper, or "piper" on PATH.</summary>
    public string ResolvePiperPath()
    {
        if (!string.IsNullOrWhiteSpace(PiperPath))
            return ResolvePath(PiperPath, PiperPath);

        var exe = OperatingSystem.IsWindows() ? "piper.exe" : "piper";
        var bundled = Path.Combine(ContentRoot, "tts", "piper", exe);
        foreach (var root in RootCandidates())
        {
            var candidate = Path.Combine(root, "tts", "piper", exe);
            if (File.Exists(candidate))
                return candidate;
        }

        return FindOnPath(exe) ?? bundled;
    }

    public bool PiperInstalled => File.Exists(ResolvePiperPath());

    /// <summary>Default model file: configured ModelPath if present, else the bundled irina voice, else any installed voice.</summary>
    public string? ResolveDefaultModelPath()
    {
        if (!string.IsNullOrWhiteSpace(ModelPath))
        {
            var configured = ResolvePath(ModelPath, ModelPath);
            if (File.Exists(configured))
                return configured;
        }

        var preferred = Path.Combine(VoicesDirectory, "ru_RU-irina-medium.onnx");
        if (File.Exists(preferred))
            return preferred;

        return Directory.Exists(VoicesDirectory)
            ? Directory.EnumerateFiles(VoicesDirectory, "*.onnx").OrderBy(p => p, StringComparer.OrdinalIgnoreCase).FirstOrDefault()
            : null;
    }

    public bool VoiceInstalled => ResolveDefaultModelPath() != null;

    /// <summary>TTS can actually synthesize right now (ignores per-request voice choice).</summary>
    public bool Available => Enabled && PiperInstalled && VoiceInstalled;

    /// <summary>All installed *.onnx voices in the voices directory, plus the configured default model if outside it.</summary>
    public IReadOnlyList<TtsVoice> ListVoices()
    {
        var defaultPath = ResolveDefaultModelPath();
        var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (Directory.Exists(VoicesDirectory))
        {
            foreach (var file in Directory.EnumerateFiles(VoicesDirectory, "*.onnx"))
                files.Add(file);
        }
        if (defaultPath != null)
            files.Add(defaultPath);

        var voices = new List<TtsVoice>();
        foreach (var file in files.OrderBy(p => p, StringComparer.OrdinalIgnoreCase))
        {
            var stem = Path.GetFileNameWithoutExtension(file);
            var parts = stem.Split('-');
            var shortName = parts.Length >= 3 ? parts[1] : stem;
            var quality = parts.Length >= 3 ? parts[^1] : string.Empty;
            var isDefault = defaultPath != null && string.Equals(file, defaultPath, StringComparison.OrdinalIgnoreCase);
            voices.Add(new TtsVoice(stem, shortName, quality, file, isDefault, ReadVoiceSampleRate(file)));
        }
        return voices;
    }

    /// <summary>
    /// Resolve a requested voice: empty/"ru"/"default" = configured default model; a full model
    /// stem ("ru_RU-irina-medium") or a short name ("irina", "ruslan", "dmitri") matches an
    /// installed voice. Returns null when nothing matches.
    /// </summary>
    public TtsVoice? ResolveVoice(string? requested)
    {
        var voices = ListVoices();
        var wanted = (requested ?? string.Empty).Trim().ToLowerInvariant();
        if (wanted.Length == 0 || wanted == "ru" || wanted == "russian" || wanted == "default")
            return voices.FirstOrDefault(v => v.IsDefault) ?? voices.FirstOrDefault();

        var byStem = voices.FirstOrDefault(v => string.Equals(v.Name, wanted, StringComparison.OrdinalIgnoreCase));
        if (byStem != null)
            return byStem;

        return voices.FirstOrDefault(v => string.Equals(v.ShortName, wanted, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>Native sample rate from the voice's .onnx.json config ("sample_rate": 22050), if readable.</summary>
    public int? ReadVoiceSampleRate(string modelPath)
    {
        try
        {
            var jsonPath = modelPath + ".json";
            if (!File.Exists(jsonPath))
                return null;
            var match = Regex.Match(File.ReadAllText(jsonPath), "\"sample_rate\"\\s*:\\s*(\\d+)");
            return match.Success && int.TryParse(match.Groups[1].Value, out var rate) && rate > 0 ? rate : null;
        }
        catch
        {
            return null;
        }
    }

    private static string? FindOnPath(string exeName)
    {
        var pathVar = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrEmpty(pathVar))
            return null;
        foreach (var dir in pathVar.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var candidate = Path.Combine(dir.Trim(), exeName);
                if (File.Exists(candidate))
                    return candidate;
            }
            catch
            {
                // Ignore malformed PATH entries.
            }
        }
        return null;
    }
}

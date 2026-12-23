using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace VoiceProxy;

public sealed record TtsResult(byte[] Bytes, string ContentType, int SampleRate, bool FromCache, string VoiceName);

public sealed class TtsNotAvailableException(string error, string detail) : Exception(detail)
{
    public string Error { get; } = error;
}

public sealed class TtsBusyException : Exception;

public sealed class TtsTimeoutException : Exception;

public sealed class TtsFailedException(string detail) : Exception(detail)
{
    public string Detail { get; } = detail;
}

/// <summary>
/// Synthesizes speech locally by running the Piper binary as a subprocess (text on stdin,
/// WAV file output). Results are cached on disk (and in memory) keyed by
/// SHA-256(voice + format + sample rate + text). A semaphore bounds concurrent subprocesses;
/// every synthesis has a timeout so a stuck Piper cannot hang the proxy.
/// </summary>
public sealed class TtsService(TtsConfig config)
{
    private readonly SemaphoreSlim _gate = new(Math.Clamp(config.MaxConcurrent, 1, 16));
    private readonly ConcurrentDictionary<string, byte[]> _memoryCache = new();

    // Bump when the audio processing (resampler / normalization / Piper params) changes,
    // so previously cached (harsher) renders are not served again.
    private const string ProcessingVersion = "q2";

    /// <summary>Fade-in/out length applied at phrase edges (raised cosine), in milliseconds.</summary>
    private const double FadeMs = 8;

    public bool MemoryCacheContains(string key) => _memoryCache.ContainsKey(key);

    private string ProcessingKey() =>
        $"{ProcessingVersion}|ns={Fmt(config.NoiseScale)}|ls={Fmt(config.LengthScale)}|nw={Fmt(config.NoiseW)}|tp={Fmt(config.TargetPeak)}";

    private static string Fmt(double value) => value.ToString("0.###", CultureInfo.InvariantCulture);

    public static string CacheKey(string voiceName, string format, int effectiveSampleRate, string text, string processing = "")
    {
        var raw = $"{voiceName.ToLowerInvariant()}|{format}|{effectiveSampleRate}|{processing}|{text}";
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(raw))).ToLowerInvariant();
    }

    public async Task<TtsResult> SynthesizeAsync(
        string text,
        TtsVoice voice,
        string format,
        int? targetSampleRate,
        CancellationToken cancellationToken)
    {
        if (!config.Enabled)
            throw new TtsNotAvailableException("tts_disabled", "TTS is disabled (Tts:Enabled=false).");
        var piperPath = config.ResolvePiperPath();
        if (!File.Exists(piperPath))
            throw new TtsNotAvailableException("tts_not_installed",
                $"Piper binary not found at '{piperPath}'. Run scripts/setup-tts.ps1 (or .sh) or set Tts:PiperPath.");
        if (!File.Exists(voice.Path))
            throw new TtsNotAvailableException("tts_not_installed",
                $"Voice model not found at '{voice.Path}'. Run scripts/setup-tts.ps1 (or .sh) or set Tts:ModelPath.");

        var nativeRate = voice.SampleRate ?? 0;
        var effectiveRate = targetSampleRate ?? nativeRate;
        var key = CacheKey(voice.Name, format, effectiveRate, text, ProcessingKey());
        var ext = format == "pcm" ? ".pcm" : ".wav";

        if (_memoryCache.TryGetValue(key, out var cached))
            return new TtsResult(cached, ContentTypeFor(format), effectiveRate, true, voice.Name);

        var cacheDir = config.CacheDirectory;
        Directory.CreateDirectory(cacheDir);
        var cachePath = Path.Combine(cacheDir, key + ext);
        if (File.Exists(cachePath))
        {
            var bytes = await File.ReadAllBytesAsync(cachePath, cancellationToken);
            StoreInMemory(key, bytes);
            var rate = effectiveRate > 0 ? effectiveRate : ReadMetaSampleRate(cachePath);
            return new TtsResult(bytes, ContentTypeFor(format), rate, true, voice.Name);
        }

        // Bound parallelism: wait for a free Piper slot, but no longer than the overall timeout.
        var timeout = TimeSpan.FromSeconds(Math.Clamp(config.TimeoutSeconds, 1, 300));
        if (!await _gate.WaitAsync(timeout, cancellationToken))
            throw new TtsBusyException();

        try
        {
            var wavBytes = await RunPiperAsync(piperPath, voice.Path, text, timeout, cancellationToken);
            var (samples, rate) = ParseWav(wavBytes);
            if (samples.Length == 0)
                throw new TtsFailedException("Piper produced empty audio.");

            var outputRate = targetSampleRate is > 0 && rate > 0 ? targetSampleRate.Value : rate;
            if (targetSampleRate is > 0 && rate > 0 && targetSampleRate.Value != rate)
                samples = Resample(samples, rate, targetSampleRate.Value);

            // Peak-normalize to the configured target (Piper peaks at full scale) and soften
            // the phrase edges, so downstream gain staging cannot push samples into clipping
            // and spliced playback does not click. Applied to every render (native rate too).
            samples = NormalizeAndFade(samples, outputRate, config.TargetPeak);

            var output = format == "pcm"
                ? ToPcmBytes(samples)
                : BuildWav(samples, outputRate > 0 ? outputRate : 22050);

            await File.WriteAllBytesAsync(cachePath, output, cancellationToken);
            WriteMeta(cachePath, outputRate);
            PruneCache(cacheDir);
            StoreInMemory(key, output);
            return new TtsResult(output, ContentTypeFor(format), outputRate, false, voice.Name);
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task<byte[]> RunPiperAsync(string piperPath, string modelPath, string text, TimeSpan timeout, CancellationToken cancellationToken)
    {
        var tmpDir = Path.Combine(config.CacheDirectory, "tmp");
        Directory.CreateDirectory(tmpDir);
        var outputWav = Path.Combine(tmpDir, Guid.NewGuid().ToString("N") + ".wav");

        var startInfo = new ProcessStartInfo
        {
            FileName = piperPath,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
            StandardInputEncoding = new UTF8Encoding(false),
        };
        startInfo.ArgumentList.Add("--model");
        startInfo.ArgumentList.Add(modelPath);
        startInfo.ArgumentList.Add("--output_file");
        startInfo.ArgumentList.Add(outputWav);
        // Softer-than-model-default Piper tuning (see TtsConfig); 0 omits the flag entirely.
        if (config.NoiseScale > 0)
        {
            startInfo.ArgumentList.Add("--noise_scale");
            startInfo.ArgumentList.Add(Fmt(config.NoiseScale));
        }
        if (config.LengthScale > 0)
        {
            startInfo.ArgumentList.Add("--length_scale");
            startInfo.ArgumentList.Add(Fmt(config.LengthScale));
        }
        if (config.NoiseW > 0)
        {
            startInfo.ArgumentList.Add("--noise_w");
            startInfo.ArgumentList.Add(Fmt(config.NoiseW));
        }

        using var process = new Process { StartInfo = startInfo };
        try
        {
            process.Start();
            var stderrTask = process.StandardError.ReadToEndAsync(cancellationToken);
            await process.StandardInput.WriteLineAsync(text);
            process.StandardInput.Close();

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(timeout);
            try
            {
                await process.WaitForExitAsync(timeoutCts.Token);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                try { process.Kill(entireProcessTree: true); } catch { /* already gone */ }
                throw new TtsTimeoutException();
            }

            var stderr = string.Empty;
            try { stderr = await stderrTask; } catch { /* best effort */ }

            if (process.ExitCode != 0 || !File.Exists(outputWav))
            {
                var detail = string.IsNullOrWhiteSpace(stderr) ? $"Piper exited with code {process.ExitCode}." : Truncate(stderr.Trim(), 500);
                throw new TtsFailedException(detail);
            }

            return await File.ReadAllBytesAsync(outputWav, cancellationToken);
        }
        finally
        {
            try { if (File.Exists(outputWav)) File.Delete(outputWav); } catch { /* best effort */ }
        }
    }

    private void StoreInMemory(string key, byte[] bytes)
    {
        if (_memoryCache.Count >= 256)
            _memoryCache.Clear();
        _memoryCache[key] = bytes;
    }

    private static string ContentTypeFor(string format) => format == "pcm" ? "audio/L16" : "audio/wav";

    private static string Truncate(string value, int max) => value.Length <= max ? value : value[..max];

    // --- WAV helpers (16-bit PCM mono) ---

    private static (short[] Samples, int SampleRate) ParseWav(byte[] wav)
    {
        if (wav.Length < 12 || Encoding.ASCII.GetString(wav, 0, 4) != "RIFF" || Encoding.ASCII.GetString(wav, 8, 4) != "WAVE")
            throw new TtsFailedException("Piper output is not a WAV file.");

        var sampleRate = 0;
        short[]? samples = null;
        var offset = 12;
        while (offset + 8 <= wav.Length)
        {
            var chunkId = Encoding.ASCII.GetString(wav, offset, 4);
            var chunkSize = BitConverter.ToInt32(wav, offset + 4);
            if (chunkSize < 0 || offset + 8 + chunkSize > wav.Length)
                break;
            if (chunkId == "fmt " && chunkSize >= 16)
            {
                sampleRate = BitConverter.ToInt32(wav, offset + 12);
            }
            else if (chunkId == "data")
            {
                var count = chunkSize / 2;
                samples = new short[count];
                for (var i = 0; i < count; i++)
                    samples[i] = BitConverter.ToInt16(wav, offset + 8 + i * 2);
            }
            offset += 8 + chunkSize + (chunkSize % 2);
        }
        return (samples ?? Array.Empty<short>(), sampleRate);
    }

    /// <summary>
    /// Windowed-sinc resampling: a Blackman-windowed sinc kernel low-passed at the lower of
    /// the two Nyquist rates, so downsampling (e.g. Piper's 22050 -> 16000 voice frames)
    /// does not fold high frequencies back as aliasing grit the way raw linear interpolation
    /// does. Kernel weights are renormalized per output sample (DC gain stays 1 at edges).
    /// </summary>
    private static short[] Resample(short[] input, int fromRate, int toRate)
    {
        if (input.Length == 0 || fromRate == toRate || fromRate <= 0 || toRate <= 0)
            return input;
        var outLength = Math.Max(1, (int)Math.Round((double)input.Length * toRate / fromRate));
        var output = new short[outLength];
        var ratio = (double)fromRate / toRate;
        // Cutoff in cycles per input sample: capped by the output Nyquist when downsampling.
        var cutoff = Math.Min(1.0, (double)toRate / fromRate);
        const double zeroCrossings = 16; // kernel half-width, in sinc zero crossings
        var halfWidth = zeroCrossings / cutoff;
        for (var i = 0; i < outLength; i++)
        {
            var center = i * ratio;
            var start = Math.Max(0, (int)Math.Ceiling(center - halfWidth));
            var end = Math.Min(input.Length - 1, (int)Math.Floor(center + halfWidth));
            double sum = 0;
            double weightSum = 0;
            for (var j = start; j <= end; j++)
            {
                var d = j - center;
                var x = Math.PI * cutoff * d;
                var sinc = Math.Abs(x) < 1e-9 ? 1.0 : Math.Sin(x) / x;
                var u = d / halfWidth;
                var window = 0.42 + 0.5 * Math.Cos(Math.PI * u) + 0.08 * Math.Cos(2 * Math.PI * u);
                var weight = cutoff * sinc * window;
                sum += input[j] * weight;
                weightSum += weight;
            }
            var value = weightSum != 0 ? sum / weightSum : input[Math.Clamp((int)Math.Round(center), 0, input.Length - 1)];
            output[i] = ClampRound(value);
        }
        return output;
    }

    /// <summary>
    /// Peak-normalizes the whole phrase to <paramref name="targetPeak"/> of full scale
    /// (gain capped at 4x for very quiet renders) and applies a short raised-cosine
    /// fade-in/out so phrase edges do not click when playback splices frames.
    /// </summary>
    private static short[] NormalizeAndFade(short[] input, int sampleRate, double targetPeak)
    {
        if (input.Length == 0)
            return input;
        var peak = 0;
        foreach (var sample in input)
            peak = Math.Max(peak, Math.Abs((int)sample));
        var gain = 1.0;
        if (targetPeak > 0 && peak > 0)
            gain = Math.Min(targetPeak * short.MaxValue / peak, 4.0);
        var fade = sampleRate > 0 ? (int)Math.Round(sampleRate * FadeMs / 1000.0) : 0;
        fade = Math.Min(fade, input.Length / 2);
        var output = new short[input.Length];
        for (var i = 0; i < input.Length; i++)
        {
            var fadeGain = 1.0;
            if (fade > 0 && i < fade)
                fadeGain = 0.5 * (1 - Math.Cos(Math.PI * i / fade));
            else if (fade > 0 && i >= input.Length - fade)
            {
                var j = input.Length - 1 - i;
                fadeGain = 0.5 * (1 - Math.Cos(Math.PI * j / fade));
            }
            output[i] = ClampRound(input[i] * gain * fadeGain);
        }
        return output;
    }

    private static short ClampRound(double value) =>
        (short)Math.Clamp((int)Math.Round(value), short.MinValue, short.MaxValue);

    private static byte[] ToPcmBytes(short[] samples)
    {
        var bytes = new byte[samples.Length * 2];
        for (var i = 0; i < samples.Length; i++)
            BitConverter.TryWriteBytes(bytes.AsSpan(i * 2, 2), samples[i]);
        return bytes;
    }

    private static byte[] BuildWav(short[] samples, int sampleRate)
    {
        using var stream = new MemoryStream();
        using var writer = new BinaryWriter(stream);
        var dataSize = samples.Length * 2;
        writer.Write(Encoding.ASCII.GetBytes("RIFF"));
        writer.Write(36 + dataSize);
        writer.Write(Encoding.ASCII.GetBytes("WAVE"));
        writer.Write(Encoding.ASCII.GetBytes("fmt "));
        writer.Write(16);
        writer.Write((short)1); // PCM
        writer.Write((short)1); // mono
        writer.Write(sampleRate);
        writer.Write(sampleRate * 2); // byte rate
        writer.Write((short)2); // block align
        writer.Write((short)16); // bits per sample
        writer.Write(Encoding.ASCII.GetBytes("data"));
        writer.Write(dataSize);
        foreach (var sample in samples)
            writer.Write(sample);
        return stream.ToArray();
    }

    // --- sidecar metadata (sample rate for raw PCM cache files) ---

    private static void WriteMeta(string cachePath, int sampleRate)
    {
        try { File.WriteAllText(cachePath + ".json", $"{{\"sampleRate\":{sampleRate}}}"); } catch { /* best effort */ }
    }

    private static int ReadMetaSampleRate(string cachePath)
    {
        try
        {
            var meta = cachePath + ".json";
            if (!File.Exists(meta))
                return 0;
            var match = System.Text.RegularExpressions.Regex.Match(File.ReadAllText(meta), "\"sampleRate\"\\s*:\\s*(\\d+)");
            return match.Success && int.TryParse(match.Groups[1].Value, out var rate) ? rate : 0;
        }
        catch
        {
            return 0;
        }
    }

    /// <summary>Keep the on-disk cache bounded: when it grows past ~1000 files, drop the oldest down to ~800.</summary>
    private static void PruneCache(string cacheDir)
    {
        try
        {
            var files = Directory.EnumerateFiles(cacheDir, "*.wav")
                .Concat(Directory.EnumerateFiles(cacheDir, "*.pcm"))
                .OrderByDescending(p => File.GetLastWriteTimeUtc(p))
                .ToList();
            if (files.Count <= 1000)
                return;
            foreach (var old in files.Skip(800))
            {
                try { File.Delete(old); File.Delete(old + ".json"); } catch { /* best effort */ }
            }
        }
        catch
        {
            // Best effort only.
        }
    }
}

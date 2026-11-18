# Speech synthesis for the transcription benchmark (npm run bench:transcribe).
#
# Reads a JSON job file: [{ "voice": "Microsoft David Desktop", "rate": 0, "text": "...", "out": "C:\\...\\x.wav" }, ...]
# and writes each utterance as a 16 kHz, 16-bit, mono WAV file with Windows' built-in
# System.Speech synthesiser. Nothing is downloaded; the voices ship with Windows.
#
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File bench-synth.ps1 -JobFile jobs.json
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File bench-synth.ps1 -ListVoices
#
param(
    [string]$JobFile = "",
    [switch]$ListVoices
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    if ($ListVoices) {
        $synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { Write-Output $_.VoiceInfo.Name }
        exit 0
    }
    if (-not $JobFile) { throw "Pass -JobFile <path to jobs.json> or -ListVoices" }
    $jobs = Get-Content -LiteralPath $JobFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $done = 0
    foreach ($job in $jobs) {
        $synth.SelectVoice([string]$job.voice)
        $synth.Rate = [int]$job.rate
        $synth.Volume = 100
        # Written to a temporary name first so an interrupted run never leaves half a file in the cache.
        $tmp = "$($job.out).part"
        $synth.SetOutputToWaveFile($tmp, $format)
        $synth.Speak([string]$job.text)
        $synth.SetOutputToNull()
        Move-Item -LiteralPath $tmp -Destination ([string]$job.out) -Force
        $done++
        if ($done % 50 -eq 0) { Write-Output "synthesised $done of $($jobs.Count)" }
    }
    Write-Output "synthesised $done of $($jobs.Count)"
} finally {
    $synth.Dispose()
}

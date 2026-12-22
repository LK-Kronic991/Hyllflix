$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$out = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding $false))
$out.AutoFlush = $true
function Say($h) { $out.WriteLine((ConvertTo-Json -InputObject $h -Compress)) }
try { Add-Type -AssemblyName System.Speech } catch { Say @{phase='error'; code='unavailable'; message=$_.Exception.Message}; exit 2 }
$all = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers())
if ($all.Count -eq 0) { Say @{phase='error'; code='no_recognizer'; message='No speech recognizer is installed'}; exit 3 }
$info = $null
foreach ($cand in @('__LANG__', 'en-GB', 'en-US')) {
  if (-not $cand) { continue }
  $info = $all | Where-Object { $_.Culture.Name -eq $cand } | Select-Object -First 1
  if ($info) { break }
}
if (-not $info) { $info = $all | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq 'en' } | Select-Object -First 1 }
if (-not $info) { $info = $all | Where-Object { $_.Culture.Name -eq [Globalization.CultureInfo]::CurrentUICulture.Name } | Select-Object -First 1 }
if (-not $info) { $info = $all[0] }
$eng = New-Object System.Speech.Recognition.SpeechRecognitionEngine($info)
$dict = New-Object System.Speech.Recognition.DictationGrammar
$dict.Name = 'dictation'
$dict.Weight = 0.8
$eng.LoadGrammar($dict)
$titlesG = $null
$eng.InitialSilenceTimeout = [TimeSpan]::FromSeconds(__INITIAL__)
$eng.BabbleTimeout = [TimeSpan]::FromSeconds(__BABBLE__)
$eng.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(700)
$eng.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(1100)
Say @{phase='ready'; culture=$info.Culture.Name}
# before 'go': optional 'titles <base64 UTF-8 JSON [{say, title}]>' lines (library titles -> a grammar)
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { exit 0 }
  if ($line -eq 'go') { break }
  if (-not $line.StartsWith('titles ')) { continue }
  try {
    $list = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line.Substring(7))))
    $ch = New-Object System.Speech.Recognition.Choices
    $n = 0
    foreach ($t in @($list)) {
      if ($t.say -and $t.title) { $ch.Add([System.Speech.Recognition.GrammarBuilder]([System.Speech.Recognition.SemanticResultValue]::new([string]$t.say, [string]$t.title))); $n++ }
    }
    if ($titlesG) { $eng.UnloadGrammar($titlesG); $titlesG = $null }
    if ($n -gt 0) {
      $gb = New-Object System.Speech.Recognition.GrammarBuilder
      $gb.Culture = $info.Culture
      $pre = New-Object System.Speech.Recognition.Choices
      foreach ($p in @('search for', 'search', 'find', 'play', 'watch', 'show me', 'put on')) { $pre.Add($p) }
      $gb.Append($pre.ToGrammarBuilder(), 0, 1)
      $gb.Append([System.Speech.Recognition.SemanticResultKey]::new('title', [System.Speech.Recognition.GrammarBuilder[]]@($ch.ToGrammarBuilder())))
      $titlesG = New-Object System.Speech.Recognition.Grammar($gb)
      $titlesG.Name = 'titles'
      $titlesG.Weight = 1.0
      $titlesG.Priority = 10
      $eng.LoadGrammar($titlesG)
    }
    Say @{phase='hints'; count=$n}
  } catch { Say @{phase='hints'; count=0; message=$_.Exception.Message} }
}
try { $eng.SetInputToDefaultAudioDevice() } catch { Say @{phase='error'; code='no_microphone'; message=$_.Exception.Message}; exit 4 }
Register-ObjectEvent -InputObject $eng -EventName SpeechHypothesized -SourceIdentifier hyp | Out-Null
Register-ObjectEvent -InputObject $eng -EventName SpeechRecognized -SourceIdentifier rec | Out-Null
Register-ObjectEvent -InputObject $eng -EventName SpeechRecognitionRejected -SourceIdentifier rej | Out-Null
Register-ObjectEvent -InputObject $eng -EventName RecognizeCompleted -SourceIdentifier done | Out-Null
Register-ObjectEvent -InputObject $eng -EventName AudioLevelUpdated -SourceIdentifier lvl | Out-Null
$eng.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Single)
Say @{phase='listening'; engine='windows'; culture=$info.Culture.Name}
$final = ''
$heard = ''
$last = -10
$running = $true
$stopping = $false
$t0 = Get-Date
while ($running) {
  $e = Wait-Event -Timeout 1
  if (-not $stopping -and ((Get-Date) - $t0).TotalSeconds -gt __MAX__) { $stopping = $true; try { $eng.RecognizeAsyncStop() } catch { } }
  if (-not $e) { continue }
  Remove-Event -EventIdentifier $e.EventIdentifier
  $a = $e.SourceEventArgs
  switch ($e.SourceIdentifier) {
    'lvl'  { $l = [int]$a.AudioLevel; if ([Math]::Abs($l - $last) -ge 4) { $last = $l; Say @{phase='level'; level=$l} } }
    'hyp'  { $heard = $a.Result.Text; Say @{phase='partial'; text=$heard} }
    'rec'  {
      $final = $a.Result.Text
      $ev = @{phase='final'; text=$final; confidence=[double]$a.Result.Confidence; grammar=[string]$a.Result.Grammar.Name}
      if ($a.Result.Grammar.Name -eq 'titles' -and $a.Result.Semantics.ContainsKey('title')) { $ev.title = [string]$a.Result.Semantics['title'].Value }
      Say $ev
    }
    'rej'  { if ($a.Result -and $a.Result.Text -and -not $final) { $final = $a.Result.Text; Say @{phase='final'; text=$final; confidence=[double]$a.Result.Confidence; lowConfidence=$true} } }
    'done' {
      if ($a.Error) { Say @{phase='error'; code='failed'; message=$a.Error.Message} }
      elseif (-not $final -and $heard) { Say @{phase='final'; text=$heard; confidence=0.0; lowConfidence=$true} }
      elseif (-not $final -and $a.InitialSilenceTimeout) { Say @{phase='error'; code='no_speech'; message='No speech heard'} }
      elseif (-not $final) { Say @{phase='error'; code='not_understood'; message='Speech not recognized'} }
      $running = $false
    }
  }
}
Say @{phase='end'}

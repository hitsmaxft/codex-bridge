export function composeVoiceTranscript(parts) {
  let transcript = "";
  for (const part of parts) {
    let text = part.text.trim();
    if (!part.punctuate) text = text.replace(/[。！？.!?，,；;：:]+$/u, "").trimEnd();
    if (!text) continue;
    const separator = transcript && /[\p{Script=Latin}\d]$/u.test(transcript) &&
      /^[\p{Script=Latin}\d]/u.test(text) ? " " : "";
    transcript += separator + text;
  }
  return transcript;
}

export function diffLineKind(line, kind = "update") {
  if (kind === "add" || kind === "delete") return kind;
  if (line === "*** Begin Patch" || line === "*** End Patch") return "skip";
  if (
    line.startsWith("*** Add File: ") ||
    line.startsWith("*** Update File: ") ||
    line.startsWith("*** Delete File: ") ||
    line.startsWith("*** Move to: ") ||
    (kind !== "apply_patch" && (line.startsWith("--- ") || line.startsWith("+++ ")))
  )
    return "file";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "delete";
  return "context";
}

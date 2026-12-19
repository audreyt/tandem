// E12's source checks, as pure functions of what grep printed. Run from the
// repository root, so every path is relative to it.

export const POINTER_PATTERN = "ydotool|uinput|virtual[-_]pointer|wlrctl|dotool";
export const POINTER_SCOPE = ["src", "helpers", "hypr", "plugin", "seat"] as const;
export const ALLOWED_POINTER_FILES = ["helpers/seat_input.py", "helpers/test_seat_input.py"] as const;
export const HOSTED_MODEL_PATTERN = "chatgpt|openai";
export const HOSTED_MODEL_SCOPE = ["src", "helpers", "hypr", "plugin"] as const;

/** Problems with the files `grep -rlE POINTER_PATTERN` named: any other file,
 * or an allowed one missing (then the check itself is not looking). */
export function pointerPathProblems(listed: string): string[] {
  const files = listed.split("\n").filter((line) => line !== "");
  const allowed: readonly string[] = ALLOWED_POINTER_FILES;
  return [
    ...files.filter((file) => !allowed.includes(file)).map((file) => `${file} names a host pointer path`),
    ...allowed.filter((file) => !files.includes(file)).map((file) => `${file} was not found by the search`),
  ];
}

export function hostedModelHits(output: string): string[] {
  return output.split("\n").filter((line) => line !== "");
}

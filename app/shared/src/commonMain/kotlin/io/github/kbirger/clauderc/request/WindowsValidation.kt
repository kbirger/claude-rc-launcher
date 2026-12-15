package io.github.kbirger.clauderc.request

// The checks of a version 2 request (request_v2.go): a Windows command line that runs as SYSTEM.

/** The only run-as user of a version 2 request. */
const val RUNAS_SYSTEM = "SYSTEM"

private const val DRIVE_ROOT_LENGTH = 3

internal fun validateWindows(request: WindowsSudoRequest) {
    refuseIf(request.runas != RUNAS_SYSTEM, "runas is not SYSTEM")
    checkProg(request.prog)
    refuseIf(!isWindowsAbs(request.cwd), "cwd is not an absolute path")
    refuseIf(!cmdlineStartsWith(request.cmdline, request.prog), "cmdline does not start with prog")
}

/** An absolute path to an .exe file. CreateProcess would run a .bat or .cmd file through cmd.exe without saying so. */
private fun checkProg(prog: String) {
    val lower = prog.lowercase()
    refuseIf(!isWindowsAbs(prog), "prog is not an absolute path")
    refuseIf(
        lower.endsWith(".bat") || lower.endsWith(".cmd"),
        "prog is a batch file: name cmd.exe and pass the file with /c",
    )
    refuseIf(!lower.endsWith(".exe"), "prog is not an .exe file")
}

/** A drive letter, a colon, a backslash, no forward slash and no "." or ".." part (IsWindowsAbs). */
internal fun isWindowsAbs(path: String): Boolean =
    hasDriveRoot(path) && '/' !in path && path.substring(DRIVE_ROOT_LENGTH).split('\\').none { it == "." || it == ".." }

private fun hasDriveRoot(path: String): Boolean =
    path.length >= DRIVE_ROOT_LENGTH && path[0].lowercaseChar() in 'a'..'z' && path[1] == ':' && path[2] == '\\'

/** The first token of the command line is the program, quoted only when it holds a space or a tab. */
internal fun cmdlineStartsWith(
    cmdline: String,
    prog: String,
): Boolean {
    val first = if (prog.any { it == ' ' || it == '\t' }) "\"$prog\"" else prog
    return cmdline == first || cmdline.startsWith("$first ")
}

---
name: write-powershell
description: Write or change a PowerShell script in this repo (scripts/*.ps1), with the language traps that fail silently and how to check a script without running it. Use when editing anything under scripts/, or when a script "does nothing" or returns the wrong type.
---

# Write PowerShell

The scripts require **PowerShell 7.6** (`pwsh`), and each says so with `#Requires -Version 7.6`;
a new one does too. Windows PowerShell 5.1 (`powershell`) is still on the machine and still the
default in some shells: run every script as `pwsh -ExecutionPolicy Bypass -File …`.

## Traps that fail silently

1. **Wrap the call site: `$files = @(Get-Files)`.** `return` unrolls a one-element array to its
   element and an empty one to `$null`. `return , $array` is the wrong fix: it breaks the
   two-element case.
2. **Name every new variable apart from each one in scope, ignoring case.** `$all` is `$All`:
   inside a function the assignment shadows the outer variable, in the same scope it overwrites it.
3. **Round explicitly** with `[math]::Truncate()`, `Floor()` or `Ceiling()`. `[int]2.5` is 2:
   it rounds half to even.
4. **Pipe every unassigned native call inside a function to `Out-Host` or `Out-Null`.** `git`,
   `npm` or `node` stdout otherwise joins the return value.
5. **`[AllowEmptyCollection()]` beside `Mandatory`** when an empty set is a legitimate input;
   `Mandatory` alone rejects `@()`, and an empty string in `[string[]]` needs
   `[AllowEmptyString()]`.
6. **`& pwsh -File` returns strings.** Call a script in-process (`& $path`) when its contract
   is an object, and never dot-source one: it shares your scope and its `exit` ends your session.
7. **Resolve the checkout from `$PSScriptRoot`**, the defining file's directory, and run your own
   worktree's copy: `test-server.ps1` builds the checkout it sits in.
8. **Format numbers with `[cultureinfo]::InvariantCulture`.** `-f` and `.ToString()` follow the
   locale, which on this machine writes `1,5` and `12.30`; parse with it too.

## Editing from an agent shell

`$` and the `Bash` tool are Git Bash: `sed` and heredocs mangle backslashes and the backtick line
continuation. Edit with the file-edit tool, then parse without running:

```powershell
$t = $null; $e = $null
[System.Management.Automation.Language.Parser]::ParseFile("$PWD\scripts\x.ps1", [ref]$t, [ref]$e) | Out-Null
$e
```

Run a script with `pwsh -File`; `cmd.exe /c "…"` swallows its output, so a failing script
looks like a silent no-op. Scripts under `#Requires -RunAsAdministrator` need the owner's elevated
shell.

# Requires a built CLI and the cached Bocal image.
# Run from the repository root with: vhs examples/bocal-lifecycle.tape
Output artifacts/bocal-lifecycle.mp4

Require node
Require ffmpeg
Require ttyd

Set Shell bash
Set Width 1280
Set Height 720
Set FontSize 18
Set Framerate 30
Set TypingSpeed 30 ms
Set PlaybackSpeed 1.0
Set CursorBlink false
Set Theme "Catppuccin Mocha"
Env PS1 "\[\e[1;36m\]bocal\[\e[0m\] \[\e[1;38;5;214m\]❯\[\e[0m\] "

# Load the local CLI wrapper and seed its isolated data directory with the cached image.
Hide
Type "source examples/bocal-lifecycle-env.sh"
Enter
Show

Type "bocal daemon start"
Enter
Sleep 1300 ms

Type "bocal sandbox create"
Enter
Sleep 1800 ms

Type "bocal sandbox shell $BOCAL_SANDBOX_ID"
Enter
Sleep 2100 ms

Type "id && uname -sr && cat /etc/alpine-release"
Enter
Sleep 2100 ms

Type "exit"
Enter
Sleep 700 ms

Type "bocal sandbox status $BOCAL_SANDBOX_ID"
Enter
Sleep 1400 ms

Type "bocal sandbox destroy $BOCAL_SANDBOX_ID"
Enter
Sleep 3000 ms

# Stop the isolated demo daemon after the sandbox has been visibly destroyed.
Hide
Type "bocal daemon stop --yes"
Enter
Sleep 300 ms

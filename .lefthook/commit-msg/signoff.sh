#!/bin/sh
# Run as a script so a message path with spaces stays one argument.
ident=$(git var GIT_COMMITTER_IDENT | sed 's/ [0-9]* [+-][0-9]*$//')
exec git interpret-trailers --if-exists doNothing --trailer "Signed-off-by: $ident" --in-place "$1"

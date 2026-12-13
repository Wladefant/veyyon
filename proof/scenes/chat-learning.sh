#!/usr/bin/env bash
# Use proof/docker/btw-branch-model.ts on the recorder network as in btw-branch-guards.sh.
# proof/record.sh --settings $'memory.backend: local\nautolearn.enabled: true\nautolearn.minToolCalls: 0\nautolearn.autoContinue: false' proof/scenes/chat-learning.sh
# Repeat with autolearn.autoContinue: true to capture the automatic offer before /learn.
settle 12
submit 'Replay malformed input after a parser change.'
expect_model_screen 'The malformed input exposed truncation' 60
pause 3
shot after-turn
slash '/learn'
expect_screen 'Proposed lesson' 30
shot review
slash '/learn accept'
expect_screen 'Lesson stored' 15
shot accepted

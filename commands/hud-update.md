---
name: hud-update
description: Actualiza Claude HUD, repara la caché y verifica la línea de estado
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/update-hud.mjs")
disable-model-invocation: true
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/update-hud.mjs"`

Informá el resultado en una línea. Si falló, conservá el diagnóstico. No repitas la ejecución.

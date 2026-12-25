<system-reminder>
{{#if decisionCheck}}
The decision is still pending. Leave that work and its dependents on hold. Check all open phases, including items outside the preview, for authorized, independent work without an owner. Respect global stops and existing leases. Continue eligible work now. If none is ready, stop. Do not poll, repeat the question, or treat silence as approval.
{{else}}
Gentle reminder: {{incompleteCount}} todo item{{#if plural}}s are{{else}} is{{/if}} still open. If you finished a task since the last `{{toolRefs.todo}}` update, mark it done now so progress stays visible; otherwise just keep working.
{{/if}}
</system-reminder>

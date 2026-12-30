Send a short native IRC notice to reachable members, excluding yourself.
{% for scope in scopes %}
- `{{ scope }}`: {% if scope == "all" %}coordinators and experts across the project{% elif scope == "coordinators" %}project coordinators only{% else %}your team's experts across logical groups{% endif %}.
{% endfor %}

Check `recipients` for individual outcomes. `empty` means nobody was targeted. After partial delivery follow up only with missed members. A receipt confirms transport, not agreement or authorization. Use direct messages for a question to one owner.

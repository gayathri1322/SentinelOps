"""Optional OpenAI-compatible LLM assistance, enabled only by environment config."""

import json
import os
from urllib.error import URLError
from urllib.request import Request, urlopen

from app.models.log import LogEntry


def suggest_root_cause(logs: list[LogEntry], fallback: str) -> tuple[str, list[int]] | None:
    """Request a cited hypothesis when configured; otherwise use local analysis.

    ``SENTINELOPS_LLM_API_KEY`` enables the optional OpenAI-compatible chat API.
    Set ``SENTINELOPS_LLM_API_URL`` and ``SENTINELOPS_LLM_MODEL`` to override its
    endpoint and model. Network or response errors safely return ``None``.
    """
    api_key = os.getenv("SENTINELOPS_LLM_API_KEY")
    if not api_key or not logs:
        return None

    endpoint = os.getenv(
        "SENTINELOPS_LLM_API_URL", "https://api.openai.com/v1/chat/completions"
    )
    model = os.getenv("SENTINELOPS_LLM_MODEL", "gpt-4o-mini")
    evidence = [
        {
            "reference": index,
            "timestamp": log.timestamp.isoformat(),
            "service": log.service_name,
            "severity": log.severity,
            "message": log.message,
        }
        for index, log in enumerate(logs, start=1)
    ]
    request_body = {
        "model": model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {
                "role": "system",
                "content": (
                    "You assist with SRE incident investigation. Use only the supplied log "
                    "evidence. Return JSON with keys possible_root_cause and evidence_references. "
                    "The cause must be a cautious hypothesis, never a certainty. Cite one or "
                    "more supplied reference numbers. If the logs are insufficient, say so. "
                    "Do not invent log entries, services, timestamps, or events."
                ),
            },
            {
                "role": "user",
                "content": json.dumps(
                    {"local_evidence_based_finding": fallback, "logs": evidence}
                ),
            },
        ],
    }
    request = Request(
        endpoint,
        data=json.dumps(request_body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )

    try:
        with urlopen(request, timeout=8) as response:
            payload = json.loads(response.read().decode("utf-8"))
        content = payload["choices"][0]["message"]["content"]
        result = json.loads(content)
        cause = result.get("possible_root_cause")
        references = result.get("evidence_references")
        if not isinstance(cause, str) or not cause.strip() or not isinstance(references, list):
            return None
        if not references or any(
            not isinstance(reference, int) or reference < 1 or reference > len(logs)
            for reference in references
        ):
            return None
        distinct_references = sorted(set(references))
        cited = ", ".join(f"#{reference}" for reference in distinct_references)
        return f"{cause.strip()} (LLM hypothesis citing log {cited}.)", distinct_references
    except (URLError, TimeoutError, OSError, ValueError, KeyError, IndexError, TypeError):
        return None

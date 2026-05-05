"""Lightweight structural tests for cloud_client public surface.

Full integration tests live in test_scholar_client (which exercises the
HTTP path with respx). Here we just verify the module imports cleanly
with the new observability wiring and the public client classes are
present + their main async methods remain async.
"""
import asyncio
import inspect


def test_cloud_client_imports_cleanly():
    from agentic_hub.core import cloud_client  # noqa: F401


def test_anthropic_client_chat_methods_are_async():
    from agentic_hub.core.cloud_client import AnthropicClient
    assert asyncio.iscoroutinefunction(AnthropicClient.chat)
    assert asyncio.iscoroutinefunction(AnthropicClient.chat_completion)
    assert asyncio.iscoroutinefunction(AnthropicClient.think_and_respond)


def test_openai_client_chat_methods_are_async():
    from agentic_hub.core.cloud_client import OpenAIClient
    assert asyncio.iscoroutinefunction(OpenAIClient.chat)
    assert asyncio.iscoroutinefunction(OpenAIClient.chat_completion)


def test_observability_decorator_imported():
    """Sanity: the module wires up the traced() decorator from observability."""
    from agentic_hub.core import cloud_client
    assert hasattr(cloud_client, "traced")

"""Debrid/cloud provider layer.

Kept import-light on purpose: `app.torbox` imports `providers.errors`, and the adapters import `app.torbox`, so this
package must not import its submodules eagerly. Use `from app.providers import registry`.
"""

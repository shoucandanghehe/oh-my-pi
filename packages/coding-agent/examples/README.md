# Examples

Example code for omp-coding-agent SDK, extensions, hooks, and custom tools.

## Directories

### [sdk/](sdk/)

Programmatic usage via `createAgentSession()`. Shows how to customize models, prompts, tools, hooks, and session management.

### [extensions/](extensions/)

Example extensions using `ExtensionAPI`: custom tools, commands, UI, and system prompt changes.

### [hooks/](hooks/)

Example hooks (`HookAPI` factories) for intercepting tool calls, adding safety gates, and integrating with external systems. They load through the extension runner.

### [custom-tools/](custom-tools/)

Example custom tools that extend the agent's capabilities.

### [tern/omp-workspace/](tern/omp-workspace/)

Tern window plugin that evenly splits native OMP agent and BTW panes when they open or close, without changing focus. It balances the active tab immediately and defers background tabs until they are selected, resetting split ratios only in the tab that received the notification.

Install or upgrade to plugin 0.3.0 (verified with Tern 0.9.37):

```sh
tern plugin install /path/to/oh-my-pi/packages/coding-agent/examples/tern/omp-workspace --force
```

Install the plugin on the machine displaying the Tern window, including when OMP runs on a remote host. For a Windows Tern window connected to WSL, pass the Windows Tern CLI a path such as `\\wsl.localhost\<distribution>\home\<user>\code\oh-my-pi\packages\coding-agent\examples\tern\omp-workspace`. Remote balancing requires OMP and the plugin from this checkout or newer releases.

## Documentation

- [SDK Reference](sdk/README.md)
- [Extensions Documentation](../../../docs/extensions.md)
- [Hooks Documentation](../../../docs/hooks.md)
- [Custom Tools Documentation](../../../docs/custom-tools.md)
- [Skills Documentation](../../../docs/skills.md)

# AppPilot native notices

The `AppPilot.Helper` executable and self-contained .NET runtime closure are generated from the C# sources in `native/AppPilot.Helper/` by the pinned .NET SDK 10.0.404. AppPilot's own sources are distributed under the repository MIT license (`LICENSE`).

The helper targets Windows x64 and uses .NET 10 Windows Desktop framework assemblies (WPF/Windows Forms) and Windows APIs. The published closure is self-contained; it must include all runtime files emitted by `dotnet publish`. The build does not bundle a separate third-party NuGet dependency by policy; SDK/framework attribution and platform redistribution terms are provided by the .NET distribution. Consult the .NET license/third-party notices accompanying the selected SDK/runtime distribution for applicable Microsoft notices. No code-signing, publisher identity, remote attestation, or provenance is asserted by the package SHA-256 manifest.

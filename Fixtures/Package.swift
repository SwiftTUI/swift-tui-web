// swift-tools-version: 6.4
import PackageDescription

let package = Package(
  name: "BrowserApp",
  platforms: [.macOS(.v15)],
  dependencies: [
    .package(url: "https://github.com/SwiftTUI/swift-tui-core.git", exact: "1.0.0-alpha.13")
  ],
  targets: [
    .executableTarget(
      name: "BrowserApp",
      dependencies: [
        .product(name: "SwiftTUIRuntime", package: "swift-tui-core"),
        .product(name: "SwiftTUIAnimatedImage", package: "swift-tui-core"),
        .product(name: "SwiftTUIWASI", package: "swift-tui-core"),
      ],
      path: "BrowserApp/Sources/BrowserApp"
    )
  ]
)

// Share one private startRuntime attempt across ready(), billing methods, and the HTTP handler.
// Acquire nothing during configuration. Release only Synza-owned resources on shutdown.

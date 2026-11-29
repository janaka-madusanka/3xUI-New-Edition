//go:build !linux

package packagerouting

import "os"

func rootOwned(info os.FileInfo) bool { return false }

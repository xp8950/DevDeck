//go:build !windows

package main

func acquireInstanceMutex(string) (func(), bool, error) {
	return func() {}, false, nil
}

func notifyFatalError(string, string) {}

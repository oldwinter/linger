package theme

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/egoist/mygo"
	"github.com/oldwinter/linger/mobile/internal/config"
)

func TestResolveAndAppearanceTokens(t *testing.T) {
	if Resolve(config.ThemeLight, true).Dark {
		t.Fatal("ThemeLight with systemDark=true should not be dark")
	}
	if !Resolve(config.ThemeDark, false).Dark {
		t.Fatal("ThemeDark with systemDark=false should be dark")
	}
	if Resolve(config.ThemeSystem, false).Dark {
		t.Fatal("ThemeSystem with systemDark=false should resolve light")
	}
	if !Resolve(config.ThemeSystem, true).Dark {
		t.Fatal("ThemeSystem with systemDark=true should resolve dark")
	}

	lightExtra := Extra(TownLight())
	darkExtra := Extra(TownDark())
	if lightExtra.OnAvatar == (TownLight().Background) || lightExtra.OnAvatar.A == 0 {
		t.Fatalf("unexpected light OnAvatar token: %+v", lightExtra.OnAvatar)
	}
	if darkExtra.OnAvatar == (TownDark().Background) || darkExtra.OnAvatar.A == 0 {
		t.Fatalf("unexpected dark OnAvatar token: %+v", darkExtra.OnAvatar)
	}

	if got := BackgroundHex(config.ThemeLight, true); got != "#F4F6F9" {
		t.Fatalf("BackgroundHex light = %q, want #F4F6F9", got)
	}
	if got := BackgroundHex(config.ThemeDark, false); got != "#0B0B0C" {
		t.Fatalf("BackgroundHex dark = %q, want #0B0B0C", got)
	}
	if got := BackgroundHex(config.ThemeSystem, true); got != "#0B0B0C" {
		t.Fatalf("BackgroundHex system dark = %q, want #0B0B0C", got)
	}
}

func TestMyGoThemeAndSystemBarMapping(t *testing.T) {
	if got := ToMyGoSource(config.ThemeSystem); got != mygo.ThemeSystem {
		t.Fatalf("ToMyGoSource(system) = %q, want %q", got, mygo.ThemeSystem)
	}
	if got := ToMyGoSource(config.ThemeLight); got != mygo.ThemeLight {
		t.Fatalf("ToMyGoSource(light) = %q, want %q", got, mygo.ThemeLight)
	}
	if got := ToMyGoSource(config.ThemeDark); got != mygo.ThemeDark {
		t.Fatalf("ToMyGoSource(dark) = %q, want %q", got, mygo.ThemeDark)
	}

	if got := ToSystemBarStyle(config.ThemeSystem); got != mygo.BarStyleAuto {
		t.Fatalf("ToSystemBarStyle(system) = %q, want %q", got, mygo.BarStyleAuto)
	}
	if got := ToSystemBarStyle(config.ThemeLight); got != mygo.BarStyleDark {
		t.Fatalf("ToSystemBarStyle(light) = %q, want %q", got, mygo.BarStyleDark)
	}
	if got := ToSystemBarStyle(config.ThemeDark); got != mygo.BarStyleLight {
		t.Fatalf("ToSystemBarStyle(dark) = %q, want %q", got, mygo.BarStyleLight)
	}
}

func TestNoMagicColorsOutsideThemePackage(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve caller path")
	}
	mobileRoot := filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
	literal := regexp.MustCompile(`ui\.(?:Hex|RGBA)\(`)
	for _, sub := range []string{"components", "screens", "shell"} {
		root := filepath.Join(mobileRoot, "internal", sub)
		err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}
			data, rErr := os.ReadFile(p)
			if rErr != nil {
				return rErr
			}
			for i, line := range strings.Split(string(data), "\n") {
				if strings.HasPrefix(strings.TrimSpace(line), "//") {
					continue
				}
				if literal.MatchString(line) {
					t.Errorf("%s:%d: color literal outside internal/theme; add a semantic token there", p, i+1)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", root, err)
		}
	}
}

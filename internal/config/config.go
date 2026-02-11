package config

import (
	"fmt"
	"os"
	"time"

	"gopkg.in/yaml.v3"
)

type Config struct {
	Services []Service `yaml:"services"`
	Server   Server    `yaml:"server"`
}

type Server struct {
	Port int `yaml:"port"`
}

type Service struct {
	Name         string        `yaml:"name"`
	URL          string        `yaml:"url,omitempty"`
	Host         string        `yaml:"host,omitempty"`
	Type         string        `yaml:"type"` // "http" or "tcp"
	Interval     time.Duration `yaml:"interval"`
	Dependencies []string      `yaml:"dependencies,omitempty"`
}

func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("reading config: %w", err)
	}

	cfg := &Config{
		Server: Server{Port: 8080},
	}
	if err := yaml.Unmarshal(data, cfg); err != nil {
		return nil, fmt.Errorf("parsing config: %w", err)
	}

	for i, svc := range cfg.Services {
		if svc.Name == "" {
			return nil, fmt.Errorf("service at index %d has no name", i)
		}
		if svc.Type == "" {
			return nil, fmt.Errorf("service %q has no type", svc.Name)
		}
		if svc.Type == "http" && svc.URL == "" {
			return nil, fmt.Errorf("service %q (http) has no url", svc.Name)
		}
		if svc.Type == "tcp" && svc.Host == "" {
			return nil, fmt.Errorf("service %q (tcp) has no host", svc.Name)
		}
		if svc.Interval == 0 {
			cfg.Services[i].Interval = 5 * time.Second
		}
	}

	return cfg, nil
}

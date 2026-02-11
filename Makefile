.PHONY: build run demo docker clean

build:
	go build -o bin/failmap ./cmd/failmap

run: build
	./bin/failmap -config failmap.example.yaml

demo:
	docker compose up --build

docker:
	docker build -t failmap .

clean:
	rm -rf bin/

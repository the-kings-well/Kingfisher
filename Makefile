# Builds and checks the add-ons.

# The update feed URL. tools/release.py sets it for releases. Empty: no automatic updates.
TALK_UPDATE_URL ?=

.PHONY: all talk check image shell claude

all: talk

talk:
	python3 -I addons/talk/build.py $(if $(TALK_UPDATE_URL),--update-url "$(TALK_UPDATE_URL)")

check:
	tools/dev.sh check

image:
	tools/dev.sh image

shell:
	tools/dev.sh shell

claude:
	tools/dev.sh claude

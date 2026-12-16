# Build the add-ons. Settings come from config.mk (not in git): copy config.mk.example and set your values.
# Without config.mk the build has no default server, and users type their server in the account wizard.
-include config.mk

# The server of new Talk accounts, for example https://cloud.example.com. Empty: users type it.
TALK_DEFAULT_SERVER ?=
# The sticker and GIF library, a folder in each user's Nextcloud files. Empty: no library until a user sets one.
TALK_LIBRARY_FOLDER ?=
# The custom emoji, a folder in each user's Nextcloud files that all users can write. Empty: users set it.
TALK_EMOJI_FOLDER ?=
# Thunderbird checks this URL for updates. tools/release.py sets it for releases. Empty: no automatic updates.
TALK_UPDATE_URL ?=

.PHONY: all talk check diagrams image shell claude

all: talk

talk:
	python3 -I addons/talk/build.py \
	  $(if $(TALK_DEFAULT_SERVER),--default-server "$(TALK_DEFAULT_SERVER)") \
	  $(if $(TALK_LIBRARY_FOLDER),--library-folder "$(TALK_LIBRARY_FOLDER)") \
	  $(if $(TALK_EMOJI_FOLDER),--emoji-folder "$(TALK_EMOJI_FOLDER)") \
	  $(if $(TALK_UPDATE_URL),--update-url "$(TALK_UPDATE_URL)")

check:
	tools/dev.sh check

# PlantUML sources in docs/diagrams -> SVG next to them (in the container: tools/dev.sh run make diagrams).
diagrams:
	tools/diagrams.sh

image:
	tools/dev.sh image

shell:
	tools/dev.sh shell

claude:
	tools/dev.sh claude

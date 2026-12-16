# Builds the add-ons. Organisation settings come from config.mk (not in git). See config.mk.example.
# Without config.mk, the build has no default settings.
-include config.mk

# The server of all Talk accounts, for example https://cloud.example.com. Empty: users type it.
TALK_DEFAULT_SERVER ?=
# The sticker and GIF library, a folder in each user's Nextcloud files. Empty: no library until a user sets one.
TALK_LIBRARY_FOLDER ?=
# The custom emoji folder in each user's Nextcloud files. All users can write it. Empty: users set it.
TALK_EMOJI_FOLDER ?=
# The update feed URL. tools/release.py sets it for releases. Empty: no automatic updates.
TALK_UPDATE_URL ?=

.PHONY: all talk check image shell claude

all: talk

talk:
	python3 -I addons/talk/build.py \
	  $(if $(TALK_DEFAULT_SERVER),--default-server "$(TALK_DEFAULT_SERVER)") \
	  $(if $(TALK_LIBRARY_FOLDER),--library-folder "$(TALK_LIBRARY_FOLDER)") \
	  $(if $(TALK_EMOJI_FOLDER),--emoji-folder "$(TALK_EMOJI_FOLDER)") \
	  $(if $(TALK_UPDATE_URL),--update-url "$(TALK_UPDATE_URL)")

check:
	tools/dev.sh check


image:
	tools/dev.sh image

shell:
	tools/dev.sh shell

claude:
	tools/dev.sh claude

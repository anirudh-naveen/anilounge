#!/bin/bash
# Vercel "Ignored Build Step": exit 0 skips the deploy, exit 1 builds.
# Skips commits that only touch the backend, native apps, docs, or tooling.
# (Kept here because vercel.json caps ignoreCommand at 256 characters.)
git diff --quiet HEAD^ HEAD -- . \
  ':(exclude)backend' \
  ':(exclude)ios' \
  ':(exclude)android' \
  ':(exclude)ios-shell' \
  ':(exclude)capacitor.config.ts' \
  ':(exclude)*.md' \
  ':(exclude)docs' \
  ':(exclude).github' \
  ':(exclude).claude' \
  ':(exclude).vscode' \
  ':(exclude)docker-compose.yml'

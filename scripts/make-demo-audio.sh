#!/bin/bash
# Generates a few synthetic demo tracks (needs ffmpeg) into ./music so you can try the deck without your own library.
set -e
cd "$(dirname "$0")/.."; mkdir -p music/Demo; cd music/Demo
gen() { ffmpeg -loglevel error -y "${@:2}" -ar 44100 -ac 2 "$1.wav"; }
gen "Warm Sine Pad"      -f lavfi -i "aevalsrc='0.25*sin(2*PI*110*t)+0.18*sin(2*PI*165*t)+0.12*sin(2*PI*220.5*t)':d=40"
gen "Pink Noise Rain"    -f lavfi -i "anoisesrc=color=pink:amplitude=0.25:d=45"
gen "Sweep Up"           -f lavfi -i "aevalsrc='0.3*sin(2*PI*(200+60*t)*t)':d=30"
gen "Square Arp"         -f lavfi -i "aevalsrc='0.18*sgn(sin(2*PI*(220+110*floor(mod(t*4,4)))*t))*(0.4+0.6*mod(t*4,1))':d=35"
gen "Kick Loop"          -f lavfi -i "aevalsrc='0.9*sin(2*PI*(55+110*exp(-12*mod(t,0.5)))*t)*exp(-6*mod(t,0.5))':d=32"
gen "Slow Drone"         -f lavfi -i "aevalsrc='0.22*sin(2*PI*55*t)+0.15*sin(2*PI*82.4*t+sin(0.3*t))':d=60"
echo "demo tracks written to music/Demo"

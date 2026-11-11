# MIXR AI transition test report

Generated 2026-11-11T21:16:48.423Z from rendered audio (production engine, offline).

## 1. Long build-up and major drop

**glass horizon → neon runner** (festival style)

- Chosen: **Loop Roll Into Drop** (technique `loopRoll`, score 103.4)
- Transition point: outgoing track at **3:05.8** (pivot), incoming from 1:16.2
- Why: loop roll 4 → 2 → 1 → ½ beats with a high-pass sweep, released straight into the next track; 124.0 → 126.0 BPM: phase-locked, +1.6% tempo glide; 8A → 9A: harmonically adjacent (no overlap, so key matters less); energy 4.5 → 4.3 (holds the floor; style wants it rising); pivot on an 8-bar phrase boundary at 3:05; 3 of the song's 3 big moments heard; energy is falling here; lands on the incoming drop at 1:16
- Sections: no protected moment near the transition
- Steps: bar 1 beat 2 (3:00): loop 4 beats of the current track → bar 1 beat 2 (3:00): sweep a high-pass filter up on the current track → bar 1 beat 2 (3:00): bring up the noise riser → bar 2 beat 2 (3:02): loop 2 beats of the current track → bar 3 beat 2 (3:04): loop 1 beat of the current track → bar 3 beat 4 (3:05): loop ½ beats of the current track → bar 4 (3:05): release the loop → bar 4 (3:05): stop the current track (3:05) → bar 4 (3:05): start the next track at 1:16 of it → bar 4 (3:05): cut the crossfader to the next track
- Audio checks: ✓ peak -0.5 dBFS, no clipping; ✓ +5.0 dB from before to after the transition; ✓ no unintended silence; ✓ incoming kicks land 18 ms from the planned beat grid (median of 8); ✓ -3.3 dB low end around the pivot vs either track alone
- Alternatives considered: Creative: Backspin + Drop @ 2:50.3 (102) · Echo Out Into Drop @ 2:50.3 (101.3) · Echo Out Into Drop @ 2:50.3 (101.3)
- Preview: previews/case1.wav

## 2. Hip-hop song with continuous vocals

**paper crowns vocal → slow tide vocal** (hiphop style)

- Chosen: **Hip-Hop Quick Cut** (technique `quickCut`, score 100.1)
- Transition point: outgoing track at **2:15.6** (pivot), incoming from 0:21.8
- Why: hard cut on the phrase downbeat, at the end of a vocal line; 92.0 → 88.0 BPM: phase-locked, -4.3% tempo glide; 6A → 7B: related key (no overlap, so key matters less); energy 3.1 → 3.3 (holds the floor); pivot on an 8-bar phrase boundary at 2:15; lets the chorus at 1:54 (heard 2×, a hook) finish; 3 of the song's 3 big moments heard; energy is falling here; lands on the incoming drop at 0:21
- Sections: lets the chorus at 1:54 (heard 2×, a hook) finish
- Steps: bar 2 (2:15): start the next track at 0:21 of it → bar 2 (2:15): stop the current track (2:15) → bar 2 (2:15): cut the crossfader to the next track
- Audio checks: ✓ peak -0.5 dBFS, no clipping; ✓ -1.0 dB from before to after the transition; ✓ no unintended silence; ✓ incoming kicks land 29 ms from the planned beat grid (median of 6); ✓ -0.3 dB low end around the pivot vs either track alone
- Alternatives considered: Backspin Cut @ 2:15.6 (100.1) · Hip-Hop Quick Cut @ 2:15.6 (100.1) · Hip-Hop Quick Cut @ 2:15.6 (100.1)
- Preview: previews/case2.wav

## 3. Two tracks with matching lyrical words

**paper crowns vocal → slow tide vocal** (hiphop style)

- Chosen: **Wordplay: “tonight.” → “Tonight,”** (technique `wordplay`, score 106.1)
- Transition point: outgoing track at **2:06.5** (pivot), incoming from 0:21.1
- Lyrical link: “…tonight” → “tonight…” (confidence 73%)
- Why: matching word: “…tonight” → “tonight…” (transcription confidence 73%); A sings “tonight.” ending at 2:06; B's line “Tonight,” (from 0:21) follows 0.79 beats later on B's own groove; B enters on the beat before its line, bass held back until the next downbeat; 92.0 → 88.0 BPM: phase-locked, -4.3% tempo glide; 6A → 7B: related key (no overlap, so key matters less); energy 3.1 → 3.3 (holds the floor); pivot on a downbeat at 2:06; the chorus at 1:54 (heard 2×, a hook) has sung its last line; would cut the chorus at 1:54 (heard 2×, a hook) 85% through; 2 of the song's 3 big moments heard
- Sections: the chorus at 1:54 (heard 2×, a hook) has sung its last line; would cut the chorus at 1:54 (heard 2×, a hook) 85% through
- Steps: bar 1 (2:01): next track starts with its bass removed → bar 3 (2:06): start the next track at 0:21 of it → bar 3 (2:06): stop the current track (2:06) → bar 3 (2:06): remove the current track's bass → bar 3 (2:06): close the current channel fader → bar 3 (2:06): cut the crossfader to the next track → bar 4 (2:09): bring in the next track's full bass
- Audio checks: ✓ peak -0.5 dBFS, no clipping; ✓ -2.2 dB from before to after the transition; ✓ no unintended silence; ⚠ incoming kicks land 41 ms from the planned beat grid (median of 7); ✓ -4.7 dB low end around the pivot vs either track alone (EQ swap in the plan)
- Whisper on the rendered preview heard: “Hands up! We are going out tonight! Say it again! Tonight! Tonight! We are going out tonight! Tonight! The city belongs to us! in my pocket, and the money talks.”
- Alternatives considered: Wordplay + Echo: “tonight.” → “Tonight,” @ 2:06.5 (106.1) · Wordplay: “Tonight.” → “Tonight,” @ 2:03.3 (104.6) · Wordplay + Echo: “Tonight.” → “Tonight,” @ 2:03.3 (104.6)
- Preview: previews/case3.wav

## 4. Compatible keys, different energy

**glass horizon → afterglow drive** (house style)

- Chosen: **Smooth Harmonic Blend** (technique `blend`, score 100.6)
- Transition point: outgoing track at **3:05.8** (pivot), incoming from 0:14.1
- Why: 16-bar blend; lows swap gradually around bar 8 so the kicks and basslines never stack; 124.0 → 128.0 BPM: phase-locked, +3.2% tempo glide; 8A → 8B: harmonically adjacent; energy 4.5 → 4.2 (holds the floor); pivot on an 8-bar phrase boundary at 3:05; 3 of the song's 3 big moments heard; energy is falling here; no clashing vocals during the overlap; arrives right on the incoming chorus at 0:29
- Sections: no protected moment near the transition
- Steps: bar 1 (2:50): start the next track at 0:14 of it → bar 1 (2:50): next track starts with its bass removed → bar 9 (3:05): remove the current track's bass → bar 9 (3:05): bring in the next track's full bass → bar 9 (3:05): fade across to the next track over 8 bars → bar 17 (3:21): stop the current track (3:21)
- Audio checks: ✓ peak -0.9 dBFS, no clipping; ✓ -2.3 dB from before to after the transition; ✓ no unintended silence; ⚠ incoming kicks land 32 ms from the planned beat grid (median of 5); ✓ -4.5 dB low end around the pivot vs either track alone (EQ swap in the plan)
- Alternatives considered: Bass Swap on the 8-bar phrase @ 3:05.8 (98.5) · Smooth Harmonic Blend @ 2:34.8 (98) · Smooth Harmonic Blend @ 2:50.3 (97.8)
- Preview: previews/case4.wav

## 5. Significantly different BPMs (174 → 138)

**cold current → tin roof** (open style)

- Chosen: **Echo Out Into Drop** (technique `echoOut`, score 93.4)
- Transition point: outgoing track at **1:17.2** (pivot), incoming from 0:41.7
- Why: dotted-eighth echo, tempo-synced to 174.0 BPM, captures the last beat; dry signal cut on the downbeat; 174.0 → 138.0 BPM: tempo jump on the cut; 4A → 8B: key clash (no overlap, so key matters less); energy 4.8 → 4.6 (holds the floor); pivot on an 8-bar phrase boundary at 1:17; leaves 11s before the build-up into the drop at 1:50; 1 of the song's 2 big moments heard; the rest of the song repeats sections already heard; arrives right on the incoming chorus at 0:41
- Sections: leaves 11s before the build-up into the drop at 1:50
- Steps: bar 2 (1:15): sweep a high-pass filter up on the current track → bar 3 (1:17): start the next track at 0:41 of it → bar 3 (1:17): tempo-synced echo throw on the current track (dotted ⅛) → bar 3 (1:17): cut the crossfader to the next track → bar 3 beat 3 (1:17): stop the current track (1:17)
- Audio checks: ✓ peak -0.5 dBFS, no clipping; ✓ -0.9 dB from before to after the transition; ✓ no unintended silence; ✓ incoming kicks land 15 ms from the planned beat grid (median of 7); ✓ -1.0 dB low end around the pivot vs either track alone
- Alternatives considered: Creative: Loop Roll + Hard Cut @ 1:17.2 (93.4) · Backspin Cut @ 1:17.2 (92.7) · Echo Out Into Drop @ 2:45.5 (92)
- Preview: previews/case5.wav

## 6. Overlapping lead vocals

**paper crowns vocal → slow tide vocal** (house style)

- Chosen: **Smooth Harmonic Blend** (technique `blend`, score 94)
- Transition point: outgoing track at **1:13.0** (pivot), incoming from 0:21.8
- Why: 16-bar blend; lows swap gradually around bar 8 so the kicks and basslines never stack; 92.0 → 88.0 BPM: phase-locked, -4.3% tempo glide; 6A → 7B: related key; energy 3.1 → 3.3 (holds the floor); pivot on an 8-bar phrase boundary at 1:13; 2 of the song's 3 big moments heard; the rest of the song repeats sections already heard; no clashing vocals during the overlap
- Sections: lets the chorus at 0:52 (heard 2×, a hook) finish
- Steps: bar 1 (0:52): start the next track at 0:21 of it → bar 1 (0:52): next track starts with its bass removed → bar 9 (1:13): remove the current track's bass → bar 9 (1:13): bring in the next track's full bass → bar 9 (1:13): fade across to the next track over 8 bars → bar 17 (1:33): stop the current track (1:33)
- Audio checks: ✓ peak -0.5 dBFS, no clipping; ✓ +2.8 dB from before to after the transition; ✓ no unintended silence; ⚠ incoming kicks land 53 ms from the planned beat grid (median of 4); ✓ -3.3 dB low end around the pivot vs either track alone (EQ swap in the plan)
- Alternatives considered: Smooth Harmonic Blend @ 1:54.8 (93.6) · Smooth Harmonic Blend @ 2:15.6 (93.5) · Bass Swap on the 8-bar phrase @ 1:13.0 (91.9)
- Preview: previews/case6.wav

## 7. Recognisable chorus near the proposed point

**paper crowns vocal → slow tide vocal** (club style)

- Chosen: **Creative: Backspin + Drop** (technique `creative`, score 97.1)
- Transition point: outgoing track at **2:15.6** (pivot), incoming from 0:21.8
- Why: backspin on the last beat of the phrase, straight into the incoming drop; 92.0 → 88.0 BPM: phase-locked, -4.3% tempo glide; 6A → 7B: related key (no overlap, so key matters less); energy 3.1 → 3.3 (holds the floor; style wants it rising); pivot on an 8-bar phrase boundary at 2:15; leaves on the last beats of the chorus at 1:54 (heard 2×, a hook); 3 of the song's 3 big moments heard; energy is falling here; lands on the incoming drop at 0:21
- Sections: lets the chorus at 1:54 (heard 2×, a hook) finish
- Steps: bar 1 beat 4 (2:14): backspin the current record over 1 beat → bar 2 (2:15): start the next track at 0:21 of it → bar 2 (2:15): close the current channel fader → bar 2 (2:15): cut the crossfader to the next track
- Audio checks: ✓ peak -0.5 dBFS, no clipping; ✓ -1.0 dB from before to after the transition; ✓ no unintended silence; ✓ incoming kicks land 29 ms from the planned beat grid (median of 6); ✓ -0.6 dB low end around the pivot vs either track alone
- Alternatives considered: Echo Out Into Drop @ 2:15.6 (95.8) · Echo Out Into Drop @ 2:15.6 (95.8) · Echo Out Into Drop @ 2:15.6 (95.8)
- Preview: previews/case7.wav

## 8. Unreliable beat detection

**tin roof → paper crowns** (club style)

- Chosen: **Fallback Crossfade** (technique `fade`, score 0)
- Transition point: outgoing track at **2:11.6** (pivot), incoming from 0:02.6
- Why: no reliable beat grid for one of the tracks, so no beat-locked technique is safe
- Sections: beat grid unusable: no structure judgement
- Steps: 
- Audio checks: ✓ peak -0.5 dBFS, no clipping; ✓ +3.5 dB from before to after the transition; ✓ no unintended silence; ⚠ incoming kicks land 50 ms from the planned beat grid (median of 4); ✓ -6.9 dB low end around the pivot vs either track alone (EQ swap in the plan)
- Alternatives considered: 
- Preview: previews/case8.wav

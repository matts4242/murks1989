# Photograph references: how these vehicles actually looked

Side-on and three-quarter photographs of the vehicles Murks 1989 models, collected so the
drawings in `web/client/src/vehicles.ts` can be checked against the real thing rather than
against memory. `../reference.md` carries the measurements; this carries the pictures.

One folder per model, named as the rules name it:

```
docs/vehicles/images/<model>/
  01-…jpg … 04-…jpg   the photographs, longest side about 1024 px
  SOURCES.md          each one's title, date, author, source, licence and file page
  sources.json        the same, for anything that wants to read it
```

`sources.json` at the top of this folder is every vehicle's list in one file.

## Where they come from, and what you may do with them

Every photograph here is from **Wikimedia Commons**, and only files under a licence that
allows reuse were kept: CC0, CC BY, CC BY-SA, or public domain. Anything under a
non-commercial or no-derivatives licence was skipped, and the collector records why. The
licence is read from the file page's Licensing section, not from the page as a whole — the
Commons site footer carries a CC BY-SA notice of its own that says nothing about the
photograph.

**A free licence is not the same as no conditions.** Nearly all of these are CC BY-SA: using
one outside this repository means naming the author, naming the licence and sharing alike.
`SOURCES.md` in each folder has what you need to do that. If you want one of these on
murks.spiralnet.io, the attribution has to go with it.

These files are reference material for drawing. **Nothing here is built into the game or
copied to the site**: the site build takes `web/client/` only, and none of this is in it.

## The search was aimed at museums

Preserved vehicles are photographed side-on, in daylight, standing still, which is exactly
what a drawing reference needs — and a museum piece is usually the only way to see a 1989
Polish People's Army vehicle at all today. So the searches asked for museum and archive
holdings first: Muzeum Wojska Polskiego, Lešany, Kubinka, Parola, Pütnitz, RAF Cosford and
the rest. Where a model had too few museum photographs the search widened.

## Caveats worth keeping in mind

- **A museum piece is not always the 1989 vehicle.** Many wear later paint, later markings
  or post-1989 modifications, and some are the Soviet original where Poland fielded a
  licence-built variant under another name (BWP-1 for the BMP-1, SKOT for the OT-64).
- **The descriptions are whatever the uploader wrote.** Some say no more than "uploaded with
  Commonist". Where the identification matters, the file page is linked.
- **Licences are as Commons reported them** when the files were collected. Commons
  occasionally re-licenses or deletes a file; the file page is the authority.

## Collecting them again

`SOURCES.md` and `sources.json` are written by the collector, not by hand. It searches
Commons over the ordinary wiki pages (its API refuses this container's address), reads each
file page for the licence and the credit, and downloads only what it may.

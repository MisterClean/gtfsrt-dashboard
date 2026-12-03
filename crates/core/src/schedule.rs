//! The static schedule, compiled into the shapes analytics needs.
//!
//! Trips sharing a shape and stop list collapse into one [`Pattern`], so stop
//! positions are solved once per pattern. Route lines are cut into directional
//! street segments ([`SegKey`]) defined by a geographic grid rather than by
//! shape IDs, which lets results merge across schedule versions.

use crate::geo::{Polyline, assign_stop_positions, remove_spikes_by, valid_coordinate};
use crate::time::ServiceDate;
use chrono::Weekday;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

/// Nominal size of a street segment. Matches the roughly 220 m cells used by
/// the CTA scorecard closely enough to keep the same reading of the map.
pub const CELL_METERS: f64 = 200.0;

/// Runs shorter than this merge into the neighbouring segment, so a shape that
/// clips the corner of a cell doesn't create a sliver with almost no data.
const MIN_BIN_METERS: f32 = 40.0;

const BEARING_SECTORS: f32 = 8.0;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RouteMeta {
    pub id: String,
    pub short_name: String,
    pub long_name: String,
    pub route_type: Option<i32>,
    pub color: String,
    pub text_color: String,
}

impl RouteMeta {
    /// The label a rider would recognise.
    pub fn label(&self) -> &str {
        [&self.short_name, &self.long_name, &self.id]
            .into_iter()
            .find(|s| !s.is_empty())
            .map_or("", String::as_str)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct StopMeta {
    pub id: String,
    pub code: String,
    pub name: String,
    pub lat: f64,
    pub lon: f64,
}

/// A directional street segment: one route, one direction, one grid cell and
/// one compass sector. Stable across schedule versions.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SegKey {
    pub route: u32,
    pub dir: u8,
    pub x: i32,
    pub y: i32,
    pub sector: u8,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct SegMeta {
    pub key: SegKey,
    pub length_m: f32,
    /// The drawn line as `[lon, lat]` pairs.
    pub path: Vec<[f32; 2]>,
}

/// A slice of a pattern falling inside one segment.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct Bin {
    pub s0: f32,
    pub s1: f32,
    pub seg: u32,
}

/// Whether a rider can board or alight at this stop on this pattern.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct StopAccess {
    pub pickup: bool,
    pub drop_off: bool,
}

impl StopAccess {
    /// GTFS type 1 prohibits service. Types 2 and 3 allow on-request service.
    pub fn from_gtfs(pickup_type: u8, drop_off_type: u8) -> Self {
        Self {
            pickup: pickup_type != 1,
            drop_off: drop_off_type != 1,
        }
    }
}

impl Default for StopAccess {
    fn default() -> Self {
        Self::from_gtfs(0, 0)
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct StopTimeOptions {
    pub timepoint: Option<bool>,
    pub access: StopAccess,
    /// In the producer's units. Used by adapters that know the feed's units.
    pub shape_dist_traveled: Option<f32>,
}

pub(crate) type StopCalls = Vec<(u32, StopAccess)>;

fn passenger_stops(access: &[StopAccess]) -> Option<(usize, usize)> {
    let first = access.iter().position(|call| call.pickup)?;
    let last = access.iter().rposition(|call| call.drop_off)?;
    (first < last).then_some((first, last))
}

/// One distinct way of running a route, including its ordered passenger calls.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Pattern {
    pub route: u32,
    pub dir: u8,
    pub shape_id: String,
    pub headsign: String,
    pub stops: Vec<u32>,
    pub stop_s: Vec<f32>,
    pub access: Vec<StopAccess>,
    pub length_m: f32,
    pub trip_count: u32,
    pub synthetic_shape: bool,
    pub bins: Vec<Bin>,
    /// Simplified line as `[lon, lat]` pairs, for drawing the route.
    pub path: Vec<[f32; 2]>,
}

impl Pattern {
    pub fn can_pick_up(&self, index: usize) -> bool {
        self.access[index].pickup
    }

    pub fn can_drop_off(&self, index: usize) -> bool {
        self.access[index].drop_off
    }

    pub fn passenger_stops(&self) -> Option<(usize, usize)> {
        passenger_stops(&self.access)
    }

    /// Original stop indices, retained for time arrays and cached stop events.
    pub fn passenger_calls(&self) -> impl Iterator<Item = usize> + '_ {
        self.passenger_stops()
            .into_iter()
            .flat_map(|(first, last)| first..=last)
            .filter(|&i| self.can_pick_up(i) || self.can_drop_off(i))
    }
}

/// One scheduled trip. Its times live in the schedule's flat arrays starting at
/// `times_start`, one entry per pattern stop.
#[derive(Clone, Debug)]
pub struct Trip {
    pub id: String,
    pub route: u32,
    pub service: u32,
    pub pattern: u32,
    pub times_start: u32,
    pub has_timepoints: bool,
    pub first_pickup_shape_dist: Option<f32>,
    pub stop_headsigns: Option<Box<StopHeadsigns>>,
}

#[derive(Clone, Debug, Default)]
pub struct StopHeadsigns {
    first: Option<(i32, String)>,
    last: Option<(i32, String)>,
}

impl StopHeadsigns {
    fn record(&mut self, sequence: i32, headsign: &str) {
        let headsign = headsign.trim();
        if headsign.is_empty() {
            return;
        }
        let first = self
            .first
            .as_ref()
            .is_none_or(|(index, _)| sequence < *index);
        let last = self
            .last
            .as_ref()
            .is_none_or(|(index, _)| sequence > *index);
        if first {
            self.first = Some((sequence, headsign.to_lowercase()));
        }
        if last {
            self.last = Some((sequence, headsign.to_lowercase()));
        }
    }

    pub fn includes(&self, destination: &str) -> bool {
        [&self.first, &self.last]
            .into_iter()
            .flatten()
            .any(|(_, headsign)| headsign == destination)
    }
}

#[derive(Clone, Debug, Default)]
struct Service {
    weekdays: [bool; 7],
    start: u32,
    end: u32,
    has_calendar: bool,
    added: FxHashSet<u32>,
    removed: FxHashSet<u32>,
}

impl Service {
    fn active(&self, date: ServiceDate) -> bool {
        if self.removed.contains(&date.0) {
            return false;
        }
        if self.added.contains(&date.0) {
            return true;
        }
        if !self.has_calendar || date.0 < self.start || date.0 > self.end {
            return false;
        }
        date.weekday()
            .is_some_and(|day| self.weekdays[day.num_days_from_monday() as usize])
    }
}

/// The geographic grid. The longitude step is derived from a whole-degree
/// latitude, so every schedule version of an agency lands on the same cells.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct Grid {
    pub lat_step: f64,
    pub lon_step: f64,
}

impl Grid {
    pub fn for_latitude(latitude: f64) -> Self {
        let lat_step = CELL_METERS / 111_320.0;
        let cos_lat = latitude.round().to_radians().cos().abs().max(0.05);
        Self {
            lat_step,
            lon_step: lat_step / cos_lat,
        }
    }

    pub fn cell(&self, lat: f64, lon: f64) -> (i32, i32) {
        (
            (lon / self.lon_step).floor() as i32,
            (lat / self.lat_step).floor() as i32,
        )
    }
}

/// A schedule compiled for analysis.
#[derive(Clone, Debug)]
pub struct Schedule {
    pub digest: String,
    pub timezone: Option<String>,
    pub routes: Vec<RouteMeta>,
    pub stops: Vec<StopMeta>,
    pub trips: Vec<Trip>,
    pub patterns: Vec<Pattern>,
    pub polylines: Vec<Polyline>,
    pub pattern_line: Vec<u32>,
    pub segs: Vec<SegMeta>,
    pub grid: Grid,
    pub center: (f64, f64),
    pub arrivals: Vec<i32>,
    pub departures: Vec<i32>,
    pub timepoints: Vec<bool>,
    pub trip_lookup: FxHashMap<String, u32>,
    pub warnings: Vec<String>,
    services: Vec<Service>,
}

impl Schedule {
    pub fn service_active(&self, trip: &Trip, date: ServiceDate) -> bool {
        self.services
            .get(trip.service as usize)
            .is_some_and(|service| service.active(date))
    }

    /// Scheduled `(arrival, departure)` at each pattern stop for a trip.
    pub fn trip_times(&self, trip: &Trip) -> (&[i32], &[i32]) {
        let start = trip.times_start as usize;
        let count = self.patterns[trip.pattern as usize].stops.len();
        (
            &self.arrivals[start..start + count],
            &self.departures[start..start + count],
        )
    }

    pub fn trip_timepoints(&self, trip: &Trip) -> &[bool] {
        let start = trip.times_start as usize;
        let count = self.patterns[trip.pattern as usize].stops.len();
        &self.timepoints[start..start + count]
    }

    /// The serializable part of the schedule that reports need after the raw
    /// tables are gone, including when a day is reloaded from the local cache.
    pub fn meta(&self) -> ScheduleMeta {
        ScheduleMeta {
            digest: self.digest.clone(),
            timezone: self.timezone.clone(),
            center: self.center,
            routes: self.routes.clone(),
            stops: self.stops.clone(),
            segs: self.segs.clone(),
            patterns: self.patterns.clone(),
        }
    }
}

/// See [`Schedule::meta`].
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ScheduleMeta {
    pub digest: String,
    pub timezone: Option<String>,
    pub center: (f64, f64),
    pub routes: Vec<RouteMeta>,
    pub stops: Vec<StopMeta>,
    pub segs: Vec<SegMeta>,
    pub patterns: Vec<Pattern>,
}

/// Parses a GTFS clock time. Hours can exceed 24 for overnight service.
pub fn parse_gtfs_time(value: &str) -> Option<i32> {
    let mut parts = value.trim().split(':');
    let hours: i32 = parts.next()?.parse().ok()?;
    let minutes: i32 = parts.next()?.parse().ok()?;
    let seconds: i32 = parts.next().map_or(Some(0), |s| s.parse().ok())?;
    let valid = (0..60).contains(&minutes) && (0..60).contains(&seconds) && hours >= 0;
    if !valid {
        return None;
    }
    hours.checked_mul(3600)?.checked_add(minutes * 60 + seconds)
}

#[derive(Default)]
struct RawTrip {
    id: String,
    route: u32,
    service: u32,
    direction: u8,
    shape: Option<u32>,
    headsign: String,
    stop_headsigns: Option<Box<StopHeadsigns>>,
}

const TIME_UNKNOWN: i32 = i32::MIN;

/// Accumulates GTFS rows, which may arrive in any batch order, from one or more
/// schedule sources. The first definition of a repeated ID wins.
#[derive(Default)]
pub struct ScheduleBuilder {
    digest: String,
    timezone: Option<String>,
    routes: Vec<RouteMeta>,
    route_ids: FxHashMap<String, u32>,
    stops: Vec<StopMeta>,
    stop_ids: FxHashMap<String, u32>,
    shape_ids: FxHashMap<String, u32>,
    shape_names: Vec<String>,
    shape_points: Vec<Vec<ShapePoint>>,
    trips: Vec<RawTrip>,
    trip_ids: FxHashMap<String, u32>,
    services: Vec<Service>,
    service_ids: FxHashMap<String, u32>,
    stop_time_rows: Vec<StopTimeRow>,
    /// Rows naming something the schedule doesn't define, or with no usable location.
    skipped_rows: usize,
    warnings: Vec<String>,
}

#[derive(Clone, Copy)]
struct ShapePoint {
    sequence: i32,
    location: (f64, f64),
    distance: Option<f32>,
}

#[derive(Clone, Copy)]
struct StopTimeRow {
    trip: u32,
    stop: u32,
    sequence: i32,
    arrival: i32,
    departure: i32,
    timepoint: Option<bool>,
    access: StopAccess,
    shape_dist_traveled: f32,
}

impl ScheduleBuilder {
    pub fn new(digest: impl Into<String>) -> Self {
        Self {
            digest: digest.into(),
            ..Self::default()
        }
    }

    pub fn set_timezone(&mut self, timezone: &str) {
        if self.timezone.is_none() && !timezone.is_empty() {
            self.timezone = Some(timezone.to_owned());
        }
    }

    pub fn add_route(&mut self, route: RouteMeta) {
        if !self.route_ids.contains_key(&route.id) {
            self.route_ids
                .insert(route.id.clone(), self.routes.len() as u32);
            self.routes.push(route);
        }
    }

    pub fn add_stop(&mut self, stop: StopMeta) {
        if !self.stop_ids.contains_key(&stop.id) {
            self.stop_ids
                .insert(stop.id.clone(), self.stops.len() as u32);
            self.stops.push(stop);
        }
    }

    pub fn add_shape_point(&mut self, shape_id: &str, sequence: i32, lat: f64, lon: f64) {
        self.add_shape_point_with_distance(shape_id, sequence, lat, lon, None);
    }

    /// Adds a vertex with an optional cumulative distance in the producer's units.
    pub fn add_shape_point_with_distance(
        &mut self,
        shape_id: &str,
        sequence: i32,
        lat: f64,
        lon: f64,
        shape_dist_traveled: Option<f32>,
    ) {
        let index = match self.shape_ids.get(shape_id) {
            Some(index) => *index,
            None => {
                let index = self.shape_names.len() as u32;
                self.shape_ids.insert(shape_id.to_owned(), index);
                self.shape_names.push(shape_id.to_owned());
                self.shape_points.push(Vec::new());
                index
            }
        };
        self.shape_points[index as usize].push(ShapePoint {
            sequence,
            location: (lat, lon),
            distance: shape_dist_traveled.filter(|value| value.is_finite() && *value >= 0.0),
        });
    }

    fn service_index(&mut self, service_id: &str) -> u32 {
        if let Some(index) = self.service_ids.get(service_id) {
            return *index;
        }
        let index = self.services.len() as u32;
        self.service_ids.insert(service_id.to_owned(), index);
        self.services.push(Service::default());
        index
    }

    pub fn add_calendar(&mut self, service_id: &str, weekdays: [bool; 7], start: u32, end: u32) {
        let index = self.service_index(service_id) as usize;
        let service = &mut self.services[index];
        service.weekdays = weekdays;
        service.start = start;
        service.end = end;
        service.has_calendar = true;
    }

    /// `exception_type` follows GTFS: 1 adds service, 2 removes it.
    pub fn add_calendar_date(&mut self, service_id: &str, date: u32, exception_type: i32) {
        let index = self.service_index(service_id) as usize;
        let service = &mut self.services[index];
        match exception_type {
            1 => {
                service.added.insert(date);
            }
            2 => {
                service.removed.insert(date);
            }
            _ => {}
        }
    }

    pub fn add_trip(
        &mut self,
        trip_id: &str,
        route_id: &str,
        service_id: &str,
        direction: Option<u8>,
        shape_id: Option<&str>,
        headsign: &str,
    ) {
        if self.trip_ids.contains_key(trip_id) {
            return;
        }
        let Some(route) = self.route_ids.get(route_id).copied() else {
            self.skipped_rows += 1;
            return;
        };
        let service = self.service_index(service_id);
        let shape = shape_id.and_then(|id| self.shape_ids.get(id).copied());
        self.trip_ids
            .insert(trip_id.to_owned(), self.trips.len() as u32);
        self.trips.push(RawTrip {
            id: trip_id.to_owned(),
            route,
            service,
            direction: direction.unwrap_or(2),
            shape,
            headsign: headsign.to_owned(),
            stop_headsigns: None,
        });
    }

    pub fn add_trip_stop_headsign(&mut self, trip_id: &str, sequence: i32, headsign: &str) {
        if !headsign.is_empty()
            && let Some(trip) = self.trip_ids.get(trip_id)
        {
            self.trips[*trip as usize]
                .stop_headsigns
                .get_or_insert_with(Box::default)
                .record(sequence, headsign);
        }
    }

    pub fn add_stop_time(
        &mut self,
        trip_id: &str,
        stop_id: &str,
        sequence: i32,
        arrival: Option<i32>,
        departure: Option<i32>,
        timepoint: Option<bool>,
    ) {
        self.add_stop_time_with_options(
            trip_id,
            stop_id,
            sequence,
            arrival,
            departure,
            StopTimeOptions {
                timepoint,
                ..Default::default()
            },
        );
    }

    pub fn add_stop_time_with_options(
        &mut self,
        trip_id: &str,
        stop_id: &str,
        sequence: i32,
        arrival: Option<i32>,
        departure: Option<i32>,
        options: StopTimeOptions,
    ) {
        let (Some(trip), Some(stop)) = (
            self.trip_ids.get(trip_id).copied(),
            self.stop_ids.get(stop_id).copied(),
        ) else {
            self.skipped_rows += 1;
            return;
        };
        // A stop with no usable location can't be placed on the line.
        let place = &self.stops[stop as usize];
        if !crate::geo::valid_coordinate(place.lat, place.lon) {
            self.skipped_rows += 1;
            return;
        }
        self.stop_time_rows.push(StopTimeRow {
            trip,
            stop,
            sequence,
            arrival: arrival.or(departure).unwrap_or(TIME_UNKNOWN),
            departure: departure.or(arrival).unwrap_or(TIME_UNKNOWN),
            timepoint: options.timepoint,
            access: options.access,
            shape_dist_traveled: options
                .shape_dist_traveled
                .filter(|d| d.is_finite() && *d >= 0.0)
                .unwrap_or(-1.0),
        });
    }

    /// Records a problem to show with every day using this schedule.
    pub fn add_warning(&mut self, warning: String) {
        self.warnings.push(warning);
    }

    /// Compiles everything added so far.
    pub fn build(self) -> Result<Schedule, String> {
        self.build_for_route_type(None)
    }

    /// Compiles a schedule for a position source that covers just one mode.
    pub fn build_for_route_type(mut self, route_type: Option<i32>) -> Result<Schedule, String> {
        if self.trips.is_empty() || self.stop_time_rows.is_empty() {
            return Err("The schedule has no usable trips or stop times.".to_owned());
        }
        self.stop_time_rows
            .sort_unstable_by_key(|row| (row.trip, row.sequence));
        self.stop_time_rows
            .dedup_by_key(|row| (row.trip, row.sequence));

        let center = stop_center(&self.stops);
        let grid = Grid::for_latitude(center.0);

        let lines: Vec<_> = self
            .shape_points
            .iter_mut()
            .map(|points| {
                points.sort_unstable_by_key(|point| point.sequence);
                CompiledShape::new(points)
            })
            .collect();

        let mut compiler = PatternCompiler::new(&self.stops, grid, &lines, &self.shape_names);
        let mut trips = Vec::with_capacity(self.trips.len());
        let mut arrivals = Vec::with_capacity(self.stop_time_rows.len());
        let mut departures = Vec::with_capacity(self.stop_time_rows.len());
        let mut timepoints = Vec::with_capacity(self.stop_time_rows.len());
        let mut trip_lookup = FxHashMap::default();
        let mut dropped = 0_usize;

        let mut start = 0;
        while start < self.stop_time_rows.len() {
            let trip_index = self.stop_time_rows[start].trip;
            let end =
                start + self.stop_time_rows[start..].partition_point(|row| row.trip == trip_index);
            let rows = &self.stop_time_rows[start..end];
            start = end;
            let raw = &mut self.trips[trip_index as usize];
            if route_type.is_some() && self.routes[raw.route as usize].route_type != route_type {
                continue;
            }
            let Some(pattern) = compiler.pattern_for(raw, rows) else {
                dropped += 1;
                continue;
            };
            let times_start = arrivals.len() as u32;
            let positions = &compiler.patterns[pattern as usize].stop_s;
            let (mut arrival, mut departure): (Vec<i32>, Vec<i32>) =
                rows.iter().map(|row| (row.arrival, row.departure)).unzip();
            if !interpolate_times(&mut arrival, &mut departure, positions) {
                dropped += 1;
                continue;
            }
            let compiled = &compiler.patterns[pattern as usize];
            let any_flag = compiled
                .passenger_calls()
                .any(|i| rows[i].timepoint == Some(true));
            let first_pickup_shape_dist = compiled.passenger_stops().and_then(|(first, _)| {
                let distance = rows[first].shape_dist_traveled;
                (distance >= 0.0).then_some(distance)
            });
            arrivals.extend(arrival);
            departures.extend(departure);
            timepoints.extend(rows.iter().map(|row| row.timepoint == Some(true)));
            trip_lookup.insert(raw.id.clone(), trips.len() as u32);
            trips.push(Trip {
                id: raw.id.clone(),
                route: raw.route,
                service: raw.service,
                pattern,
                times_start,
                has_timepoints: any_flag,
                first_pickup_shape_dist,
                stop_headsigns: raw.stop_headsigns.take(),
            });
            compiler.patterns[pattern as usize].trip_count += 1;
        }
        if self.skipped_rows > 0 {
            self.warnings.push(format!(
                "{} schedule rows refer to a route or stop the schedule doesn't define, or a stop with no location, and were left out.",
                self.skipped_rows
            ));
        }
        if dropped > 0 {
            self.warnings.push(format!(
                "{dropped} scheduled trips have no usable geometry or times and were left out."
            ));
        }
        if trips.is_empty() {
            return Err("No scheduled trip could be placed on a route shape.".to_owned());
        }
        let PatternCompiler {
            patterns,
            polylines,
            pattern_line,
            segs,
            ..
        } = compiler;
        Ok(Schedule {
            digest: self.digest,
            timezone: self.timezone,
            routes: self.routes,
            stops: self.stops,
            trips,
            patterns,
            polylines,
            pattern_line,
            segs,
            grid,
            center,
            arrivals,
            departures,
            timepoints,
            trip_lookup,
            warnings: self.warnings,
            services: self.services,
        })
    }
}

fn stop_center(stops: &[StopMeta]) -> (f64, f64) {
    let valid: Vec<&StopMeta> = stops
        .iter()
        .filter(|s| crate::geo::valid_coordinate(s.lat, s.lon))
        .collect();
    if valid.is_empty() {
        return (0.0, 0.0);
    }
    let count = valid.len() as f64;
    (
        valid.iter().map(|s| s.lat).sum::<f64>() / count,
        valid.iter().map(|s| s.lon).sum::<f64>() / count,
    )
}

/// Fills blank times in by distance along the line. Returns `false` when the
/// trip has no anchor time to interpolate from.
fn interpolate_times(arrival: &mut [i32], departure: &mut [i32], positions: &[f32]) -> bool {
    let known: Vec<usize> = (0..arrival.len())
        .filter(|i| departure[*i] != TIME_UNKNOWN)
        .collect();
    let (Some(&first), Some(&last)) = (known.first(), known.last()) else {
        return false;
    };
    for i in 0..first {
        arrival[i] = arrival[first];
        departure[i] = arrival[first];
    }
    for i in last + 1..arrival.len() {
        arrival[i] = departure[last];
        departure[i] = departure[last];
    }
    for pair in known.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        let span = (positions[b] - positions[a]).max(0.0);
        for i in a + 1..b {
            let fraction = if span > 0.0 {
                (positions[i] - positions[a]) / span
            } else {
                (i - a) as f32 / (b - a) as f32
            };
            let value =
                departure[a] + ((arrival[b] - departure[a]) as f32 * fraction).round() as i32;
            arrival[i] = value;
            departure[i] = value;
        }
    }
    true
}

struct CompiledShape {
    line: Polyline,
    distances: Vec<(f32, f32)>,
}

impl CompiledShape {
    fn new(points: &[ShapePoint]) -> Option<Self> {
        let kept = remove_spikes_by(points, |point| point.location);
        let locations: Vec<_> = kept.iter().map(|point| point.location).collect();
        let line = Polyline::from_lat_lon(&locations)?;
        let distances = Self::distance_anchors(points, &kept, &line).unwrap_or_default();
        Some(Self { line, distances })
    }

    fn distance_anchors(
        points: &[ShapePoint],
        kept: &[ShapePoint],
        line: &Polyline,
    ) -> Option<Vec<(f32, f32)>> {
        // Validate the original order, including vertices removed as stop spikes.
        let mut published = points.iter().filter_map(|point| point.distance);
        let first = published.next()?;
        published.try_fold(first, |previous, next| (next >= previous).then_some(next))?;

        let mut line_index = 0;
        let mut anchors: Vec<(f32, f32)> = Vec::new();
        let mut plateau_start = 0.0;
        for point in kept {
            let (lat, lon) = point.location;
            if valid_coordinate(lat, lon)
                && line.xy.get(line_index) == Some(&line.frame.to_xy(lat, lon))
            {
                if let Some(distance) = point.distance {
                    let meters = line.cum[line_index];
                    if let Some(last) = anchors.last_mut()
                        && last.0 == distance
                    {
                        // Short plateaus are common around vertices in producer feeds.
                        // A long one cannot distinguish physically separate passes.
                        if meters - plateau_start > 40.0 {
                            return None;
                        }
                        last.1 = f32::midpoint(plateau_start, meters);
                    } else {
                        plateau_start = meters;
                        anchors.push((distance, meters));
                    }
                }
                // Polyline also removes near-duplicate points. Advance only when
                // this vertex survived that pass.
                line_index += 1;
            }
        }
        let &(first_distance, first_meters) = anchors.first()?;
        let &(last_distance, last_meters) = anchors.last()?;
        let scale =
            f64::from(last_meters - first_meters) / f64::from(last_distance - first_distance);
        if !scale.is_finite() || scale <= 0.0 {
            return None;
        }
        for pair in anchors.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            let meters = f64::from(b.1 - a.1);
            let expected = f64::from(b.0 - a.0) * scale;
            // Allow rounding and cleaned stop spikes, but reject grossly
            // inconsistent distance intervals regardless of the chosen units.
            if (meters - expected).abs() > 30.0 + 4.0 * meters.min(expected) {
                return None;
            }
        }
        Some(anchors)
    }

    fn distance_hints(&self, rows: &[StopTimeRow]) -> Vec<u32> {
        if self.distances.len() < 2 {
            return Vec::new();
        }
        let mut hints = Vec::with_capacity(rows.len());
        let mut previous = -1.0;
        for row in rows {
            let distance = row.shape_dist_traveled;
            if distance >= 0.0 {
                if distance < previous {
                    return Vec::new();
                }
                previous = distance;
            }
            // Bits give the placement cache a stable key with a canonical NaN
            // standing for an absent or unbracketed hint.
            hints.push(self.meters_at(distance).unwrap_or(f32::NAN).to_bits());
        }
        if hints.iter().all(|&bits| f32::from_bits(bits).is_nan()) {
            hints.clear();
        }
        hints
    }

    fn meters_at(&self, distance: f32) -> Option<f32> {
        let index = self.distances.partition_point(|point| point.0 < distance);
        let &(upper, end) = self.distances.get(index)?;
        if distance == upper {
            return Some(end);
        }
        let &(lower, start) = self.distances.get(index.checked_sub(1)?)?;
        let fraction = (distance - lower) / (upper - lower);
        Some(start + fraction * (end - start))
    }
}

#[derive(Default)]
struct PatternVariants {
    by_hints: FxHashMap<Vec<u32>, u32>,
    placements: Vec<u32>,
}

struct PatternCompiler<'a> {
    stops: &'a [StopMeta],
    grid: Grid,
    lines: &'a [Option<CompiledShape>],
    shape_names: &'a [String],
    pattern_ids: FxHashMap<(Option<u32>, u32, u8, StopCalls), PatternVariants>,
    bin_cache: FxHashMap<(u32, u32, u8, [u32; 2]), Vec<Bin>>,
    seg_ids: FxHashMap<SegKey, u32>,
    patterns: Vec<Pattern>,
    polylines: Vec<Polyline>,
    line_ids: FxHashMap<u32, u32>,
    pattern_line: Vec<u32>,
    segs: Vec<SegMeta>,
}

impl<'a> PatternCompiler<'a> {
    fn new(
        stops: &'a [StopMeta],
        grid: Grid,
        lines: &'a [Option<CompiledShape>],
        shape_names: &'a [String],
    ) -> Self {
        Self {
            stops,
            grid,
            lines,
            shape_names,
            pattern_ids: FxHashMap::default(),
            bin_cache: FxHashMap::default(),
            seg_ids: FxHashMap::default(),
            patterns: Vec::new(),
            polylines: Vec::new(),
            line_ids: FxHashMap::default(),
            pattern_line: Vec::new(),
            segs: Vec::new(),
        }
    }

    fn pattern_for(&mut self, trip: &RawTrip, rows: &[StopTimeRow]) -> Option<u32> {
        if rows.len() < 2 {
            return None;
        }
        let calls: StopCalls = rows.iter().map(|row| (row.stop, row.access)).collect();
        let shape = trip
            .shape
            .filter(|shape| self.lines.get(*shape as usize).is_some_and(Option::is_some));
        let key = (shape, trip.route, trip.direction, calls);
        let hints = shape.map_or_else(Vec::new, |shape| {
            self.lines[shape as usize]
                .as_ref()
                .map_or_else(Vec::new, |shape| shape.distance_hints(rows))
        });
        if let Some(index) = self
            .pattern_ids
            .get(&key)
            .and_then(|variants| variants.by_hints.get(&hints))
        {
            return Some(*index);
        }
        let (shape_key, route, direction, _) = key;
        let (stop_list, access): (Vec<_>, Vec<_>) = key.3.iter().copied().unzip();

        // A trip without a shape gets a straight-line path through its stops.
        let (line_index, synthetic) = match shape_key {
            Some(shape) => (self.intern_line(shape), false),
            None => {
                let points: Vec<(f64, f64)> = stop_list
                    .iter()
                    .map(|stop| {
                        let stop = &self.stops[*stop as usize];
                        (stop.lat, stop.lon)
                    })
                    .collect();
                let line = Polyline::from_lat_lon(&points)?;
                self.polylines.push(line);
                ((self.polylines.len() - 1) as u32, true)
            }
        };
        let line = &self.polylines[line_index as usize];
        let stop_xy: Vec<[f32; 2]> = stop_list
            .iter()
            .map(|stop| {
                let stop = &self.stops[*stop as usize];
                line.frame.to_xy(stop.lat, stop.lon)
            })
            .collect();
        let stop_s = if hints.is_empty() {
            assign_stop_positions(line, &stop_xy)
        } else {
            let hints: Vec<_> = hints.iter().copied().map(f32::from_bits).collect();
            crate::geo::assign_stop_positions_with_hints(line, &stop_xy, &hints)
        };
        if let Some(variants) = self.pattern_ids.get_mut(&key)
            && let Some(&index) = variants
                .placements
                .iter()
                .find(|&&index| self.patterns[index as usize].stop_s == stop_s)
        {
            variants.by_hints.insert(hints, index);
            return Some(index);
        }
        let length_m = line.length();
        // Match against the whole shape, but only draw and index passenger streets.
        let (path, bins) = match passenger_stops(&access) {
            Some((first, last)) if stop_s[last] > stop_s[first] => {
                let span = [stop_s[first], stop_s[last]];
                (
                    simplify_path(line, span),
                    self.bins_for(line_index, route, direction, span),
                )
            }
            _ => (Vec::new(), Vec::new()),
        };
        let shape_id = shape_key
            .and_then(|shape| self.shape_names.get(shape as usize).cloned())
            .unwrap_or_default();

        let index = self.patterns.len() as u32;
        self.patterns.push(Pattern {
            route,
            dir: direction,
            shape_id,
            headsign: trip.headsign.clone(),
            stops: stop_list,
            access,
            stop_s,
            length_m,
            trip_count: 0,
            synthetic_shape: synthetic,
            bins,
            path,
        });
        self.pattern_line.push(line_index);
        let variants = self.pattern_ids.entry(key).or_default();
        variants.placements.push(index);
        variants.by_hints.insert(hints, index);
        Some(index)
    }

    fn intern_line(&mut self, shape: u32) -> u32 {
        if let Some(index) = self.line_ids.get(&shape) {
            return *index;
        }
        let line = self.lines[shape as usize]
            .as_ref()
            .expect("pattern_for only passes shapes whose line exists")
            .line
            .clone();
        let index = self.polylines.len() as u32;
        self.polylines.push(line);
        self.line_ids.insert(shape, index);
        index
    }

    /// Cuts only the passenger portion into street segments, in full-shape coordinates.
    fn bins_for(&mut self, line_index: u32, route: u32, direction: u8, span: [f32; 2]) -> Vec<Bin> {
        let key = (line_index, route, direction, span.map(f32::to_bits));
        if let Some(bins) = self.bin_cache.get(&key) {
            return bins.clone();
        }
        let line = self.polylines[line_index as usize].clone();
        let [start, end] = span;
        let mut bins = Vec::new();
        let mut run_start = start;
        let mut run_key = self.seg_key(&line, start, route, direction);
        let mut s = ((start / 20.0).floor() + 1.0) * 20.0;
        while s < end {
            let next = self.seg_key(&line, s, route, direction);
            if run_key != next {
                self.push_bin(&line, &mut bins, run_key, run_start, s);
                run_key = next;
                run_start = s;
            }
            s += 20.0;
        }
        self.push_bin(&line, &mut bins, run_key, run_start, end);
        self.bin_cache.insert(key, bins.clone());
        bins
    }

    fn seg_key(&self, line: &Polyline, s: f32, route: u32, dir: u8) -> SegKey {
        let (lat, lon) = line.frame.to_lat_lon(line.point_at(s));
        let (x, y) = self.grid.cell(lat, lon);
        let sector_width = 360.0 / BEARING_SECTORS;
        let sector = ((line.bearing_at(s) + sector_width / 2.0) / sector_width).floor() as u32
            % BEARING_SECTORS as u32;
        SegKey {
            route,
            dir,
            x,
            y,
            sector: sector as u8,
        }
    }

    fn push_bin(&mut self, line: &Polyline, bins: &mut Vec<Bin>, key: SegKey, s0: f32, s1: f32) {
        let span = s1 - s0;
        if span <= 0.0 {
            return;
        }
        // Slivers extend the previous bin rather than creating a new segment.
        if span < MIN_BIN_METERS
            && let Some(previous) = bins.last_mut()
        {
            previous.s1 = s1;
            self.extend_seg(line, previous.seg, s0, s1);
            return;
        }
        let seg = match self.seg_ids.get(&key).copied() {
            Some(seg) => {
                self.extend_seg(line, seg, s0, s1);
                seg
            }
            None => {
                let seg = self.segs.len() as u32;
                self.seg_ids.insert(key, seg);
                self.segs.push(SegMeta {
                    key,
                    length_m: span,
                    path: path_between(line, s0, s1),
                });
                seg
            }
        };
        bins.push(Bin { s0, s1, seg });
    }

    /// Keeps the longest slice seen for a segment as its drawn line and length.
    fn extend_seg(&mut self, line: &Polyline, seg: u32, s0: f32, s1: f32) {
        let span = s1 - s0;
        let meta = &mut self.segs[seg as usize];
        if span > meta.length_m {
            meta.length_m = span;
            meta.path = path_between(line, s0, s1);
        }
    }
}

fn points_between(line: &Polyline, s0: f32, s1: f32) -> Vec<[f32; 2]> {
    let mut points = vec![line.point_at(s0)];
    let first = line.cum.partition_point(|c| *c <= s0);
    let last = line.cum.partition_point(|c| *c < s1);
    points.extend(line.xy.iter().take(last).skip(first).copied());
    points.push(line.point_at(s1));
    points
}

fn path_between(line: &Polyline, s0: f32, s1: f32) -> Vec<[f32; 2]> {
    points_between(line, s0, s1)
        .into_iter()
        .map(|xy| {
            let (lat, lon) = line.frame.to_lat_lon(xy);
            [lon as f32, lat as f32]
        })
        .collect()
}

/// Thins a route line for drawing with Douglas-Peucker at about 8 m.
fn simplify_path(line: &Polyline, [start, end]: [f32; 2]) -> Vec<[f32; 2]> {
    let points = points_between(line, start, end);
    const TOLERANCE: f32 = 8.0;
    let count = points.len();
    let mut keep = vec![false; count];
    keep[0] = true;
    keep[count - 1] = true;
    let mut stack = vec![(0, count - 1)];
    while let Some((a, b)) = stack.pop() {
        if b <= a + 1 {
            continue;
        }
        let (pa, pb) = (points[a], points[b]);
        let (dx, dy) = (pb[0] - pa[0], pb[1] - pa[1]);
        let length = (dx * dx + dy * dy).sqrt().max(0.001);
        let mut farthest = (a, 0.0_f32);
        for (i, p) in points.iter().enumerate().take(b).skip(a + 1) {
            let offset = ((p[0] - pa[0]) * dy - (p[1] - pa[1]) * dx).abs() / length;
            if offset > farthest.1 {
                farthest = (i, offset);
            }
        }
        if farthest.1 > TOLERANCE {
            keep[farthest.0] = true;
            stack.push((a, farthest.0));
            stack.push((farthest.0, b));
        }
    }
    points
        .iter()
        .zip(&keep)
        .filter(|(_, k)| **k)
        .map(|(xy, _)| {
            let (lat, lon) = line.frame.to_lat_lon(*xy);
            [lon as f32, lat as f32]
        })
        .collect()
}

/// Converts `weekday` flags in Monday-first order for [`ScheduleBuilder::add_calendar`].
pub fn weekday_flags(flags: impl Fn(Weekday) -> bool) -> [bool; 7] {
    [
        Weekday::Mon,
        Weekday::Tue,
        Weekday::Wed,
        Weekday::Thu,
        Weekday::Fri,
        Weekday::Sat,
        Weekday::Sun,
    ]
    .map(flags)
}

#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;

    /// One straight north-south route of about 4.4 km with five stops, one
    /// weekday trip every ten minutes between 07:00 and 09:00, and a timepoint at
    /// each end. Stops sit roughly 1.1 km apart.
    pub fn line_route() -> Schedule {
        let mut builder = ScheduleBuilder::new("v1:test");
        builder.set_timezone("America/Chicago");
        builder.add_route(RouteMeta {
            id: "R1".into(),
            short_name: "1".into(),
            long_name: "Main Street".into(),
            route_type: Some(3),
            color: "AA0000".into(),
            text_color: "FFFFFF".into(),
        });
        let lat = |i: usize| 43.0 + 0.01 * i as f64;
        for i in 0..5 {
            builder.add_stop(StopMeta {
                id: format!("S{i}"),
                code: String::new(),
                name: format!("Stop {i}"),
                lat: lat(i),
                lon: -89.0,
            });
        }
        for i in 0..=8 {
            builder.add_shape_point("SH1", i, 43.0 + 0.005 * f64::from(i), -89.0);
        }
        builder.add_calendar(
            "WK",
            weekday_flags(|d| !matches!(d, Weekday::Sat | Weekday::Sun)),
            20260101,
            20261231,
        );
        for trip in 0..12 {
            let id = format!("T{trip}");
            builder.add_trip(&id, "R1", "WK", Some(0), Some("SH1"), "Northbound");
            let start = 7 * 3600 + trip * 600;
            for stop in 0..5 {
                let time = start + stop * 300;
                builder.add_stop_time(
                    &id,
                    &format!("S{stop}"),
                    stop,
                    Some(time),
                    Some(time),
                    Some(stop == 0 || stop == 4),
                );
            }
        }
        builder.build().unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOOP_DATE: ServiceDate = ServiceDate(20261120);
    const LOOP_SHAPE: [([f32; 2], f32); 9] = [
        ([0.0, 0.0], 0.0),
        ([0.0, 200.0], 200.0),
        ([200.0, 200.0], 400.0),
        ([200.0, 0.0], 600.0),
        ([-200.0, 0.0], 1000.0),
        ([-200.0, 200.0], 1200.0),
        ([0.0, 200.0], 1400.0),
        ([0.0, 700.0], 1900.0),
        ([0.0, 1200.0], 2400.0),
    ];
    const LOOP_START: i32 = 8 * 3600;

    fn loop_schedule(
        unit: impl Fn(f32) -> f32,
        shape_distance: impl Fn(usize, f32) -> Option<f32>,
        trip_terminals: &[(&str, Option<f32>)],
    ) -> Schedule {
        let frame = crate::geo::LocalFrame::new(41.9, -87.65);
        let mut builder = ScheduleBuilder::new("published-distance");
        builder.add_calendar_date("service", LOOP_DATE.0, 1);
        builder.add_route(RouteMeta {
            id: "loop".into(),
            short_name: "loop".into(),
            long_name: String::new(),
            route_type: Some(3),
            color: String::new(),
            text_color: String::new(),
        });
        for (i, (point, meters)) in LOOP_SHAPE.into_iter().enumerate() {
            let (lat, lon) = frame.to_lat_lon(point);
            builder.add_shape_point_with_distance(
                "shape",
                i as i32,
                lat,
                lon,
                shape_distance(i, unit(meters)),
            );
        }
        for (i, (point, _)) in LOOP_SHAPE[6..].iter().enumerate() {
            let (lat, lon) = frame.to_lat_lon(*point);
            builder.add_stop(StopMeta {
                id: i.to_string(),
                code: String::new(),
                name: String::new(),
                lat,
                lon,
            });
        }
        for &(trip, first_distance) in trip_terminals {
            builder.add_trip(trip, "loop", "service", Some(0), Some("shape"), "");
            for (i, &(_, meters)) in LOOP_SHAPE[6..].iter().enumerate() {
                let time = LOOP_START + meters as i32 / 5;
                let distance = if i == 0 { first_distance } else { Some(meters) };
                builder.add_stop_time_with_options(
                    trip,
                    &i.to_string(),
                    i as i32,
                    Some(time),
                    Some(time),
                    StopTimeOptions {
                        shape_dist_traveled: distance.map(&unit),
                        ..Default::default()
                    },
                );
            }
        }
        builder.build().unwrap()
    }

    #[test]
    fn published_distances_select_the_passenger_visit_and_split_only_distinct_placements() {
        for factor in [0.001, 1.0, 3.28084] {
            let schedule = loop_schedule(
                |meters| (meters + 90.0) * factor,
                |i, distance| (i % 2 == 0).then_some(distance),
                &[
                    ("early", Some(200.0)),
                    ("late", Some(1400.0)),
                    ("same-late", Some(1402.0)),
                ],
            );
            let early = schedule.trips[schedule.trip_lookup["early"] as usize].pattern;
            let late = schedule.trips[schedule.trip_lookup["late"] as usize].pattern;
            assert_ne!(early, late, "scale {factor}");
            assert_eq!(
                schedule.trips[schedule.trip_lookup["same-late"] as usize].pattern,
                late
            );
            let early = &schedule.patterns[early as usize];
            let late = &schedule.patterns[late as usize];
            assert!((early.stop_s[0] - 200.0).abs() < 1.0);
            assert!((late.stop_s[0] - 1400.0).abs() < 1.0, "{:?}", late.stop_s);
            assert_eq!(early.stop_s[1..], late.stop_s[1..]);
            assert!((late.bins[0].s0 - 1400.0).abs() < 1.0);

            let mut library = crate::library::Library::default();
            let mut meta = schedule.meta();
            library.add_schedule(&meta);
            assert_eq!(library.patterns.len(), 2);
            meta.digest.push_str("-repeat");
            library.add_schedule(&meta);
            assert_eq!(library.patterns.len(), 2);
        }
    }

    #[test]
    fn short_published_distance_plateaus_keep_the_shape_calibrated() {
        let frame = crate::geo::LocalFrame::new(41.9, -87.65);
        let points =
            [(0.0, 0.0), (100.0, 1.0), (120.0, 1.0), (220.0, 2.0)].map(|(meters, distance)| {
                ShapePoint {
                    sequence: meters as i32,
                    location: frame.to_lat_lon([meters, 0.0]),
                    distance: Some(distance),
                }
            });
        let shape = CompiledShape::new(&points).unwrap();
        assert!((shape.meters_at(1.0).unwrap() - 110.0).abs() < 0.1);
        assert!((shape.meters_at(1.5).unwrap() - 165.0).abs() < 0.1);
    }

    #[test]
    fn dubious_distances_keep_geometric_stop_placement() {
        for scenario in 0..5 {
            let start = match scenario {
                3 => 1450.0, // points beyond the repeated stop
                4 => 3000.0, // out of range
                _ => 1400.0,
            };
            let schedule = loop_schedule(
                |meters| meters,
                |i, distance| match scenario {
                    0 => None,
                    1 if i == 3 => Some(50.0),   // not cumulative
                    2 if i == 7 => Some(2399.0), // implausible local scale
                    _ => Some(distance),
                },
                &[("trip", Some(start))],
            );
            assert!(
                (schedule.patterns[0].stop_s[0] - 200.0).abs() < 1.0,
                "scenario {scenario}"
            );
        }
        let mut schedule = loop_schedule(
            |meters| meters,
            |_, distance| Some(distance),
            &[("trip", None)],
        );
        assert!((schedule.patterns.remove(0).stop_s[0] - 200.0).abs() < 1.0);
    }

    #[test]
    fn pullout_past_the_first_stop_does_not_count_as_passenger_service() {
        use crate::cube::Coverage;
        use crate::day::process_day;
        use crate::rt::{RawFix, RtBuffer};
        use crate::time::Clock;

        let schedule = loop_schedule(
            |meters| meters / 1000.0,
            |_, distance| Some(distance),
            &[("trip", Some(1400.0))],
        );
        let frame = crate::geo::LocalFrame::new(41.9, -87.65);
        let clock = Clock::fixed(-6 * 3600);
        let mut now = clock.service_origin(LOOP_DATE).unwrap() + i64::from(LOOP_START);
        let mut buffer = RtBuffer::default();
        for (i, pair) in LOOP_SHAPE.windows(2).enumerate() {
            let [(a, s0), (b, s1)] = [pair[0], pair[1]];
            let steps = ((s1 - s0) / 50.0) as u32;
            for j in u32::from(i > 0)..=steps {
                let f = j as f32 / steps as f32;
                let (lat, lon) =
                    frame.to_lat_lon([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
                buffer.push(RawFix {
                    fetch: now as f64,
                    timestamp: now as f64,
                    lat: lat as f32,
                    lon: lon as f32,
                    trip_id: Some(b"trip"),
                    vehicle_id: Some(b"bus"),
                    route_id: Some(b"loop"),
                    start_date: None,
                    start_time: None,
                    occupancy: -1,
                    differential: false,
                });
                now += 10;
            }
        }
        let day = process_day(
            &schedule,
            &mut buffer,
            LOOP_DATE,
            &clock,
            &Coverage::complete(),
            &[],
        )
        .unwrap();
        let departure = day
            .events
            .iter()
            .find(|event| event.stop_index == 0)
            .unwrap();
        assert!(
            (departure.observed - departure.scheduled).abs() < 15,
            "{departure:?}"
        );
        assert!((930.0..970.0).contains(&day.cube.quality.meters_kept));
    }

    #[test]
    fn parses_overnight_times_and_rejects_invalid_ones() {
        assert_eq!(parse_gtfs_time("25:10:05"), Some(25 * 3600 + 10 * 60 + 5));
        assert_eq!(parse_gtfs_time(" 7:05:00"), Some(7 * 3600 + 5 * 60));
        assert_eq!(parse_gtfs_time("07:65:00"), None);
        assert_eq!(parse_gtfs_time(""), None);
    }

    #[test]
    fn compiles_trips_into_one_pattern_with_ordered_stop_positions() {
        let schedule = fixtures::line_route();
        assert_eq!(schedule.patterns.len(), 1);
        assert_eq!(schedule.trips.len(), 12);
        let pattern = &schedule.patterns[0];
        assert_eq!(pattern.trip_count, 12);
        assert!(pattern.stop_s.windows(2).all(|w| w[0] < w[1]));
        assert!(
            (pattern.stop_s[1] - 1113.2).abs() < 5.0,
            "{:?}",
            pattern.stop_s
        );
    }

    #[test]
    fn stop_access_distinguishes_patterns_and_preserves_original_shape_distances() {
        let template = fixtures::line_route();
        let mut builder = ScheduleBuilder::new("access");
        builder.add_route(template.routes[0].clone());
        for (i, stop) in template.stops.iter().enumerate() {
            builder.add_stop(stop.clone());
            builder.add_shape_point("shape", i as i32, stop.lat, stop.lon);
        }
        for (trip_id, restrict) in [("through", false), ("short", true)] {
            builder.add_trip(trip_id, "R1", "weekday", Some(0), Some("shape"), "");
            for (i, stop) in template.stops.iter().enumerate() {
                let restricted = restrict && (i == 0 || i == 2 || i == 4);
                let access = if restricted {
                    StopAccess::from_gtfs(1, 1)
                } else {
                    StopAccess::from_gtfs(2, 3)
                };
                builder.add_stop_time_with_options(
                    trip_id,
                    &stop.id,
                    i as i32,
                    Some(i as i32 * 60),
                    None,
                    StopTimeOptions {
                        access,
                        timepoint: Some(i == 0),
                        shape_dist_traveled: Some(i as f32 * 3000.0),
                    },
                );
            }
        }
        let schedule = builder.build().unwrap();
        let through = &schedule.trips[schedule.trip_lookup["through"] as usize];
        let short = &schedule.trips[schedule.trip_lookup["short"] as usize];
        assert_ne!(through.pattern, short.pattern);
        assert!(through.has_timepoints);
        assert!(!short.has_timepoints);
        assert_eq!(short.first_pickup_shape_dist, Some(3000.0));
        let pattern = &schedule.patterns[short.pattern as usize];
        assert_eq!(pattern.passenger_calls().collect::<Vec<_>>(), [1, 3]);
        assert_eq!(pattern.bins.first().unwrap().s0, pattern.stop_s[1]);
        assert_eq!(pattern.bins.last().unwrap().s1, pattern.stop_s[3]);
        let mut library = crate::library::Library::default();
        library.add_schedule(&schedule.meta());
        assert_eq!(library.patterns.len(), 2);
        let shared = &library.patterns[short.pattern as usize];
        assert_eq!(shared.stop_s[1], 0.0);
        assert_eq!(shared.stop_s[3], shared.length_m);
        assert_eq!(shared.bins.first().unwrap().s0, 0.0);
        assert_eq!(shared.bins.last().unwrap().s1, shared.length_m);
    }

    #[test]
    fn bins_cover_the_whole_line_contiguously_and_reference_real_segments() {
        let schedule = fixtures::line_route();
        let pattern = &schedule.patterns[0];
        assert_eq!(pattern.bins.first().unwrap().s0, 0.0);
        assert!((pattern.bins.last().unwrap().s1 - pattern.length_m).abs() < 0.01);
        assert!(
            pattern
                .bins
                .windows(2)
                .all(|w| (w[0].s1 - w[1].s0).abs() < 0.01)
        );
        assert!(
            pattern
                .bins
                .iter()
                .all(|b| (b.seg as usize) < schedule.segs.len())
        );
        // 4.4 km at a 200 m grid.
        assert!(
            (18..=26).contains(&pattern.bins.len()),
            "{}",
            pattern.bins.len()
        );
    }

    #[test]
    fn segment_keys_do_not_depend_on_schedule_contents() {
        // Regenerating the schedule must yield identical keys.
        let a = fixtures::line_route();
        let b = fixtures::line_route();
        assert_eq!(a.segs[3].key, b.segs[3].key);
        assert_eq!(a.grid, Grid::for_latitude(43.3));
    }

    #[test]
    fn calendar_exceptions_override_the_weekly_pattern() {
        let mut builder = ScheduleBuilder::new("x");
        builder.add_calendar(
            "A",
            weekday_flags(|d| d == Weekday::Mon),
            20261101,
            20261130,
        );
        builder.add_calendar_date("A", 20261103, 1);
        builder.add_calendar_date("A", 20261102, 2);
        let service = &builder.services[0];
        assert!(!service.active(ServiceDate(20261102)), "a removed Monday");
        assert!(service.active(ServiceDate(20261103)), "an added Tuesday");
        assert!(service.active(ServiceDate(20261109)), "an ordinary Monday");
        assert!(!service.active(ServiceDate(20261207)), "past the end date");
    }

    #[test]
    fn blank_stop_times_interpolate_by_distance() {
        let mut arrival = vec![100, TIME_UNKNOWN, 300];
        let mut departure = vec![100, TIME_UNKNOWN, 300];
        assert!(interpolate_times(
            &mut arrival,
            &mut departure,
            &[0.0, 500.0, 2000.0]
        ));
        assert_eq!(arrival[1], 150);
        let mut none = vec![TIME_UNKNOWN];
        let mut none_d = vec![TIME_UNKNOWN];
        assert!(!interpolate_times(&mut none, &mut none_d, &[0.0]));
    }

    #[test]
    fn an_absurd_clock_time_is_rejected_not_wrapped() {
        assert_eq!(parse_gtfs_time("99999999:00:00"), None);
    }

    #[test]
    fn rows_naming_unknown_things_are_counted_in_a_warning() {
        let mut builder = ScheduleBuilder::new("x");
        builder.add_route(RouteMeta {
            id: "R".into(),
            short_name: "1".into(),
            long_name: String::new(),
            route_type: Some(3),
            color: String::new(),
            text_color: String::new(),
        });
        for (id, lat) in [("A", 43.0), ("B", 43.01), ("BAD", 0.0)] {
            builder.add_stop(StopMeta {
                id: id.into(),
                code: String::new(),
                name: id.into(),
                lat,
                lon: if lat == 0.0 { 0.0 } else { -89.0 },
            });
        }
        builder.add_calendar("D", [true; 7], 20260101, 20261231);
        builder.add_trip("T", "R", "D", Some(0), None, "");
        builder.add_trip("NO_ROUTE", "MISSING", "D", Some(0), None, "");
        builder.add_stop_time("T", "A", 1, Some(0), Some(0), None);
        builder.add_stop_time("T", "BAD", 2, Some(60), Some(60), None);
        builder.add_stop_time("T", "MISSING", 3, Some(120), Some(120), None);
        builder.add_stop_time("T", "B", 4, Some(180), Some(180), None);
        let schedule = builder.build().unwrap();
        assert_eq!(schedule.patterns[0].stops.len(), 2);
        assert!(
            schedule
                .warnings
                .iter()
                .any(|w| w.starts_with("3 schedule rows")),
            "{:?}",
            schedule.warnings
        );
    }

    #[test]
    fn empty_schedule_is_an_error_not_a_panic() {
        assert!(ScheduleBuilder::new("x").build().is_err());
    }
}

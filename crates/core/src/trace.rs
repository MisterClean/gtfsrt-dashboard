//! Map-matching: turning GPS fixes into progress along a route line.
//!
//! Each fix is projected onto the pattern's line inside a window that moves
//! forward with the vehicle, which keeps the match on the correct pass of a loop
//! or out-and-back shape. Progress then only ever goes forward.

use crate::geo::{Polyline, Projection, chord_m, distance};

/// The rules applied before an interval counts toward speed. The tags match the
/// thresholds documented in the CTA scorecard and `docs/metrics.md`.
#[derive(Clone, Copy, Debug)]
pub struct TraceRules {
    /// Fixes farther than this from the line are treated as off-route.
    pub max_offset_m: f32,
    /// \[T2\] A run of pairs moving no more than `standstill_move_m` that lasts at
    /// least `standstill_s` is a hold or a parked bus, not traffic.
    pub standstill_move_m: f32,
    pub standstill_s: f32,
    /// \[T3\] Do not bridge reporting gaps longer than this.
    pub max_gap_s: f32,
    /// \[T5\] Along-line progress must be supported by GPS movement.
    pub geometry_factor: f32,
    pub geometry_slack_m: f32,
    /// \[T6\] Absolute speed backstop.
    pub max_speed_mps: f32,
    /// Intervals below this speed count as time standing still.
    pub stopped_mps: f32,
}

impl TraceRules {
    /// Thresholds for road and rail modes. `max_speed_mps` is the only rule that
    /// differs: 80 mph for street modes and 150 mph for rail.
    pub fn for_route_type(route_type: Option<i32>) -> Self {
        let rail = matches!(
            crate::mode::Mode::from_route_type(route_type),
            crate::mode::Mode::Rail | crate::mode::Mode::Ferry
        );
        Self {
            max_offset_m: 120.0,
            standstill_move_m: 30.48,
            standstill_s: 600.0,
            max_gap_s: 180.0,
            geometry_factor: 2.0,
            geometry_slack_m: 457.2,
            max_speed_mps: if rail { 67.0 } else { 35.8 },
            stopped_mps: 0.9,
        }
    }
}

/// One time-ordered position along the line. `s` never decreases.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TracePoint {
    pub t: i64,
    pub s: f32,
    pub lat: f32,
    pub lon: f32,
}

#[derive(Clone, Debug, Default)]
pub struct Trace {
    pub points: Vec<TracePoint>,
    pub off_route: u32,
    pub backward: u32,
}

/// How much worse an earlier pass of a loop can fit a fix and still be preferred.
const EARLIER_PASS_SLACK_M: f32 = 25.0;
/// Two traces progressing within this distance are equally good explanations.
const PROGRESS_TIE_M: f32 = 50.0;
/// Maximum apparent advance of an isolated GPS excursion across a terminal edge.
const MAX_TERMINAL_EXCURSION_M: f32 = 60.0;
/// The following report must return to the same staging position.
const TERMINAL_RETURN_M: f32 = 15.0;

#[derive(Clone, Copy)]
pub(crate) struct PassengerSpan {
    pub stop_s: [f32; 2],
    pub edge_s: [f32; 2],
}

/// Fixes must already be sorted by time and unique per time.
///
/// A line can pass the first fix's position more than once, on a loop or an
/// out-and-back. Each pass is tried in full, and the one that best explains the whole
/// run wins. Choosing by the schedule alone would send a late vehicle to the wrong
/// pass, which would lose the worst trips and flatter on-time performance. `expected_s`
/// estimates progress from the schedule and only settles real ties.
pub fn match_fixes(
    line: &Polyline,
    fixes: &[(i64, f32, f32)],
    rules: &TraceRules,
    expected_s: impl Fn(i64) -> Option<f32>,
) -> Trace {
    match_fixes_with_passenger_span(line, fixes, rules, None, expected_s)
}

/// The passenger span supplies the last stop for the terminal-hook projection.
/// The full line remains available to follow movement on either side of service.
pub(crate) fn match_fixes_with_passenger_span(
    line: &Polyline,
    fixes: &[(i64, f32, f32)],
    rules: &TraceRules,
    passenger_span: Option<PassengerSpan>,
    expected_s: impl Fn(i64) -> Option<f32>,
) -> Trace {
    for (index, &(t, lat, lon)) in fixes.iter().enumerate() {
        let point = line.frame.to_xy(f64::from(lat), f64::from(lon));
        let passes: Vec<Projection> = line
            .candidates(point, rules.max_offset_m)
            .into_iter()
            .filter(|pass| pass.offset <= rules.max_offset_m)
            .collect();
        if passes.is_empty() {
            continue;
        }
        let expected = expected_s(t);
        let settled_by_schedule =
            |pass: Projection| expected.map_or(pass.s, |s| (pass.s - s).abs());
        let mut best: Option<(Trace, Projection)> = None;
        for pass in passes {
            let candidate = follow_from(line, &fixes[index..], pass, rules, passenger_span);
            let better = best.as_ref().is_none_or(|(current, current_pass)| {
                match candidate.off_route.cmp(&current.off_route) {
                    std::cmp::Ordering::Less => true,
                    std::cmp::Ordering::Greater => false,
                    std::cmp::Ordering::Equal => {
                        let gained = progress(&candidate) - progress(current);
                        if gained.abs() > PROGRESS_TIE_M {
                            gained > 0.0
                        } else {
                            settled_by_schedule(pass) < settled_by_schedule(*current_pass)
                        }
                    }
                }
            });
            if better {
                best = Some((candidate, pass));
            }
        }
        if let Some((mut trace, _)) = best {
            trace.off_route += index as u32;
            return trace;
        }
    }
    Trace {
        off_route: fixes.len() as u32,
        ..Trace::default()
    }
}

fn progress(trace: &Trace) -> f32 {
    match (trace.points.first(), trace.points.last()) {
        (Some(first), Some(last)) => last.s - first.s,
        _ => 0.0,
    }
}

/// Walks the fixes forward from a known position on the line. The first fix is the
/// one `start` was projected from.
fn follow_from(
    line: &Polyline,
    fixes: &[(i64, f32, f32)],
    start: Projection,
    rules: &TraceRules,
    passenger_span: Option<PassengerSpan>,
) -> Trace {
    let mut trace = Trace::default();
    let &(t0, lat0, lon0) = &fixes[0];
    trace.points.push(TracePoint {
        t: t0,
        s: start.s,
        lat: lat0,
        lon: lon0,
    });
    let mut previous = (t0, start.s);
    for (index, &(t, lat, lon)) in fixes.iter().enumerate().skip(1) {
        // A frozen GPS unit can repeat an old fix. Time must also move forward.
        if t < previous.0 {
            continue;
        }
        let point = line.frame.to_xy(f64::from(lat), f64::from(lon));
        let elapsed = (t - previous.0) as f32;
        let reach = rules.max_speed_mps * elapsed + 200.0;
        let terminal = match passenger_span {
            None => Some(line.length()),
            // Demand progress through the run before using this exception on
            // a short loop whose origin may also be near its final stop.
            Some(span) if previous.1 >= f32::midpoint(span.stop_s[0], span.stop_s[1]) => {
                Some(span.stop_s[1])
            }
            Some(_) => None,
        };
        let found = line
            .earliest_pass_in_window_with_terminal(
                point,
                previous.1 - 60.0,
                previous.1 + reach,
                EARLIER_PASS_SLACK_M,
                terminal,
            )
            .filter(|fit| fit.offset <= rules.max_offset_m);
        let Some(found) = found else {
            trace.off_route += 1;
            continue;
        };
        if let Some(span) = passenger_span
            && let Some(&next) = fixes.get(index + 1)
            && fixes[index - 1].0 == previous.0
            && let Some(last) = trace.points.last()
            && is_terminal_excursion(line, last, (t, found.s), next, span, rules)
        {
            trace.backward += 1;
            continue;
        }
        if found.s < previous.1 - 30.0 {
            trace.backward += 1;
        }
        let s = found.s.max(previous.1);
        trace.points.push(TracePoint { t, s, lat, lon });
        previous = (t, s);
    }
    trace
}

fn is_terminal_excursion(
    line: &Polyline,
    last: &TracePoint,
    (time, projected): (i64, f32),
    (next_time, next_lat, next_lon): (i64, f32, f32),
    span: PassengerSpan,
    rules: &TraceRules,
) -> bool {
    if projected - last.s > MAX_TERMINAL_EXCURSION_M
        || (next_time - last.t) as f32 > rules.max_gap_s
    {
        return false;
    }
    let Some(edge) = span
        .edge_s
        .into_iter()
        .find(|&edge| last.s < edge && projected >= edge)
    else {
        return false;
    };
    let previous = line.frame.to_xy(f64::from(last.lat), f64::from(last.lon));
    let next = line.frame.to_xy(f64::from(next_lat), f64::from(next_lon));
    if distance(previous, next) > TERMINAL_RETURN_M {
        return false;
    }
    let before = line.nearest_in_window(next, last.s - TERMINAL_RETURN_M, edge);
    let reach = rules.max_speed_mps * (next_time - time) as f32 + 200.0;
    let ahead = line.nearest_in_window(next, edge, projected + reach);
    // A genuine terminal loop can return the vehicle near the previous fix.
    // Keep the crossing if the next report also fits the line beyond the edge.
    before.is_some_and(|before| {
        before.s < edge && ahead.is_none_or(|ahead| ahead.offset > before.offset + 5.0)
    })
}

/// One interval supported by two GPS fixes, possibly clipped at a service boundary.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Interval {
    pub t0: f64,
    pub t1: f64,
    pub s0: f32,
    pub s1: f32,
}

impl Interval {
    pub fn seconds(&self) -> f32 {
        (self.t1 - self.t0) as f32
    }
    pub fn meters(&self) -> f32 {
        self.s1 - self.s0
    }

    pub fn midpoint(&self) -> i64 {
        f64::midpoint(self.t0, self.t1).floor() as i64
    }

    fn time_at(&self, s: f32) -> f64 {
        let fraction = f64::from(s - self.s0) / f64::from(self.meters());
        self.t0 + (self.t1 - self.t0) * fraction
    }

    fn clipped(self, start: f32, end: f32) -> Option<Self> {
        if self.s1 <= start || self.s0 >= end || start >= end {
            return None;
        }
        let mut clipped = self;
        if self.s0 < start {
            clipped.s0 = start;
            clipped.t0 = self.time_at(start);
        }
        if self.s1 > end {
            clipped.s1 = end;
            clipped.t1 = self.time_at(end);
        }
        Some(clipped)
    }
}

/// Why intervals were dropped, for the quality funnel. Reasons overlap in the
/// source data, so each is counted at the first rule that removed it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct IntervalCounts {
    pub pairs: u32,
    pub layover: u32,
    pub long_gap: u32,
    pub geometry: u32,
    pub too_fast: u32,
    pub standstill: u32,
    pub kept: u32,
    pub layover_s: f32,
    pub standstill_s: f32,
}

/// Supported passenger travel, plus the matched fixes needed to time stop passes.
pub struct ServiceTrace<'a> {
    points: &'a [TracePoint],
    sections: Vec<u32>,
    pub coverage: Vec<Interval>,
    pub speed: Vec<Interval>,
}

#[derive(Clone, Copy)]
pub struct Crossing {
    pub time: f64,
    /// Crossings with a different section have an unsupported pair between them.
    pub section: u32,
}

impl ServiceTrace<'_> {
    /// The first supported crossing of a zone edge. The bracketing pair can start
    /// before service begins or end after it ends.
    pub fn crossing(&self, target: f32) -> Option<Crossing> {
        let index = self.points.partition_point(|p| p.s < target);
        self.crossing_at(index, target)
    }

    /// At the origin terminal, wait until progress moves beyond the zone. A fix
    /// exactly on the edge can be followed by more terminal staging.
    pub fn terminal_departure(&self, target: f32) -> Option<Crossing> {
        let index = self.points.partition_point(|p| p.s <= target);
        self.crossing_at(index, target)
    }

    fn crossing_at(&self, index: usize, target: f32) -> Option<Crossing> {
        let previous = index.checked_sub(1)?;
        let after = self.points.get(index)?;
        let section = self.sections[index];
        if self.sections[previous] != section {
            return None;
        }
        Some(Crossing {
            time: interval(self.points[previous], *after).time_at(target),
            section,
        })
    }
}

/// Validate the original pairs before clipping. A short fragment of a jump or
/// reporting gap does not become reliable just because it crosses a boundary.
pub fn service_trace<'a>(
    trace: &'a Trace,
    start: f32,
    end: f32,
    rules: &TraceRules,
    max_event_gap_s: f32,
    counts: &mut IntervalCounts,
) -> ServiceTrace<'a> {
    let points = &trace.points;
    let mut sections = Vec::with_capacity(points.len());
    sections.push(0);
    let mut coverage = Vec::new();
    let mut speed = Vec::new();
    let mut section = 0;
    for pair in points.windows(2) {
        counts.pairs += 1;
        let (a, b) = (pair[0], pair[1]);
        let full = interval(a, b);
        let seconds = full.seconds();
        let clipped = full.clipped(start, end);
        let failure = pair_failure(a, b, &full, rules);
        if seconds > max_event_gap_s || failure.is_some() {
            section += 1;
        } else if let Some(clipped) = clipped {
            coverage.push(clipped);
        }
        sections.push(section);

        let Some(clipped) = clipped else {
            counts.layover += 1;
            counts.layover_s += seconds;
            continue;
        };
        if seconds > rules.max_gap_s {
            counts.long_gap += 1;
            continue;
        }
        match failure {
            Some(PairFailure::Time) => continue,
            Some(PairFailure::Geometry) => {
                counts.geometry += 1;
                continue;
            }
            Some(PairFailure::TooFast) => {
                counts.too_fast += 1;
                continue;
            }
            None => {}
        }
        counts.layover_s += (seconds - clipped.seconds()).max(0.0);
        speed.push(clipped);
    }
    ServiceTrace {
        points,
        sections,
        coverage,
        speed: remove_standstills(speed, rules, counts),
    }
}

fn interval(a: TracePoint, b: TracePoint) -> Interval {
    Interval {
        t0: a.t as f64,
        t1: b.t as f64,
        s0: a.s,
        s1: b.s,
    }
}

enum PairFailure {
    Time,
    Geometry,
    TooFast,
}

fn pair_failure(
    a: TracePoint,
    b: TracePoint,
    interval: &Interval,
    rules: &TraceRules,
) -> Option<PairFailure> {
    let seconds = interval.seconds();
    if seconds <= 0.0 {
        return Some(PairFailure::Time);
    }
    let meters = interval.meters();
    let crow = chord_m(
        f64::from(a.lat),
        f64::from(a.lon),
        f64::from(b.lat),
        f64::from(b.lon),
    ) as f32;
    if meters > rules.geometry_factor * crow + rules.geometry_slack_m {
        return Some(PairFailure::Geometry);
    }
    if meters / seconds > rules.max_speed_mps {
        return Some(PairFailure::TooFast);
    }
    None
}

/// \[T2\] Drops runs of near-stationary pairs long enough to be a hold. Ordinary
/// stop and signal time stays in the measurement.
fn remove_standstills(
    kept: Vec<Interval>,
    rules: &TraceRules,
    counts: &mut IntervalCounts,
) -> Vec<Interval> {
    let mut output = Vec::with_capacity(kept.len());
    let mut run: Vec<Interval> = Vec::new();
    let mut run_seconds = 0.0_f32;
    let flush = |run: &mut Vec<Interval>,
                 run_seconds: &mut f32,
                 output: &mut Vec<Interval>,
                 counts: &mut IntervalCounts| {
        if *run_seconds >= rules.standstill_s {
            counts.standstill += run.len() as u32;
            counts.standstill_s += *run_seconds;
        } else {
            output.append(run);
        }
        run.clear();
        *run_seconds = 0.0;
    };
    for interval in kept {
        if run
            .last()
            .is_some_and(|previous| previous.t1 != interval.t0)
        {
            flush(&mut run, &mut run_seconds, &mut output, counts);
        }
        if interval.meters() <= rules.standstill_move_m {
            run_seconds += interval.seconds();
            run.push(interval);
        } else {
            flush(&mut run, &mut run_seconds, &mut output, counts);
            output.push(interval);
        }
    }
    flush(&mut run, &mut run_seconds, &mut output, counts);
    counts.kept += output.len() as u32;
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> TraceRules {
        TraceRules::for_route_type(Some(3))
    }

    /// About 4.4 km due north.
    fn line() -> Polyline {
        Polyline::from_lat_lon(&[(43.0, -89.0), (43.04, -89.0)]).unwrap()
    }

    fn point(t: i64, s: f32) -> TracePoint {
        TracePoint {
            t,
            s,
            lat: 43.0 + s / 111_320.0,
            lon: -89.0,
        }
    }

    #[test]
    fn matching_tracks_steady_progress_along_the_line() {
        let line = line();
        let fixes: Vec<(i64, f32, f32)> = (0..20)
            .map(|i| (i * 20, 43.0 + 0.001 * i as f32, -89.0))
            .collect();
        let trace = match_fixes(&line, &fixes, &rules(), |_| None);
        assert_eq!(trace.points.len(), 20);
        assert!(trace.points.windows(2).all(|w| w[1].s > w[0].s));
        assert!((trace.points[19].s - 19.0 * 111.32).abs() < 3.0);
    }

    #[test]
    fn gps_jitter_cannot_move_a_vehicle_backward() {
        let line = line();
        let fixes = [
            (0, 43.0100, -89.0),
            (20, 43.0095, -89.0),
            (40, 43.0120, -89.0),
        ];
        let trace = match_fixes(&line, &fixes, &rules(), |_| None);
        assert!(trace.points[1].s >= trace.points[0].s);
        assert_eq!(trace.backward, 1);
    }

    #[test]
    fn fixes_far_from_the_line_count_as_off_route() {
        let line = line();
        let fixes = [(0, 43.01, -89.0), (20, 43.012, -88.98), (40, 43.014, -89.0)];
        let trace = match_fixes(&line, &fixes, &rules(), |_| None);
        assert_eq!(trace.off_route, 1);
        assert_eq!(trace.points.len(), 2);
    }

    #[test]
    fn on_an_out_and_back_line_the_schedule_hint_picks_the_right_first_pass() {
        let line = Polyline::from_lat_lon(&[(43.0, -89.0), (43.02, -89.0), (43.0, -89.0)]).unwrap();
        let fixes = [(0, 43.005, -89.0)];
        let early = match_fixes(&line, &fixes, &rules(), |_| Some(500.0));
        let late = match_fixes(&line, &fixes, &rules(), |_| Some(3900.0));
        assert!(early.points[0].s < 1000.0);
        assert!(late.points[0].s > 3000.0);
    }

    #[test]
    fn a_late_vehicle_on_a_loop_starts_at_the_beginning_not_the_end() {
        // A closed loop: start and end are the same place. The vehicle is so late that
        // the schedule expects it near the end of the line while it is at the start.
        let line = Polyline::from_lat_lon(&[
            (43.0, -89.0),
            (43.02, -89.0),
            (43.02, -88.97),
            (43.0, -88.97),
            (43.0, -89.0),
        ])
        .unwrap();
        let fixes: Vec<(i64, f32, f32)> = (0..30)
            .map(|i| (i64::from(i) * 20, 43.0 + 0.0005 * i as f32, -89.0))
            .collect();
        let trace = match_fixes(&line, &fixes, &rules(), |_| Some(line.length() * 0.9));
        assert_eq!(trace.off_route, 0, "every fix fits when started correctly");
        assert_eq!(trace.points.len(), 30);
        assert!(trace.points[0].s < 100.0, "{}", trace.points[0].s);
        assert!(trace.points[29].s > 1000.0, "{}", trace.points[29].s);
    }

    #[test]
    fn with_nothing_else_to_go_on_the_schedule_settles_which_pass() {
        let line = Polyline::from_lat_lon(&[(43.0, -89.0), (43.02, -89.0), (43.0, -89.0)]).unwrap();
        let fixes = [(0, 43.005, -89.0)];
        let early = match_fixes(&line, &fixes, &rules(), |_| Some(0.0));
        let late = match_fixes(&line, &fixes, &rules(), |_| Some(line.length()));
        assert!(early.points[0].s < line.length() / 2.0);
        assert!(late.points[0].s > line.length() / 2.0);
    }

    #[test]
    fn a_vehicle_returning_along_the_same_street_follows_the_return_leg() {
        // An out-and-back along one street, reporting every 20 seconds.
        let line = Polyline::from_lat_lon(&[(43.0, -89.0), (43.02, -89.0), (43.0, -89.0)]).unwrap();
        let mut fixes: Vec<(i64, f32, f32)> = Vec::new();
        for i in 0..=40 {
            let lat = if i <= 20 {
                43.0 + 0.001 * i as f32
            } else {
                43.04 - 0.001 * i as f32
            };
            fixes.push((i64::from(i) * 20, lat, -89.0));
        }
        let trace = match_fixes(&line, &fixes, &rules(), |_| None);
        assert_eq!(trace.off_route, 0);
        let last = trace.points.last().unwrap().s;
        assert!(last > line.length() * 0.95, "{last} of {}", line.length());
    }

    #[test]
    fn a_passenger_terminal_hook_times_arrival_before_pull_in_even_with_a_shape_tail() {
        let frame = crate::geo::LocalFrame::new(43.0, -89.0);
        let mut fixes: Vec<_> = (0..=30)
            .map(|i| {
                let (lat, lon) = frame.to_lat_lon([0.0, 50.0 * i as f32]);
                (i64::from(i) * 20, lat as f32, lon as f32)
            })
            .collect();
        for (time, xy) in [
            (620, [15.0, 1500.0]),
            (640, [15.0, 1450.0]), // stops 10 m short of the terminal
            (660, [15.0, 1450.0]),
            (680, [15.0, 1450.0]),
            (700, [15.0, 1450.0]),
            (720, [75.0, 1440.0]),
        ] {
            let (lat, lon) = frame.to_lat_lon(xy);
            fixes.push((time, lat as f32, lon as f32));
        }
        for with_tail in [false, true] {
            let mut shape = vec![[0.0, 0.0], [0.0, 1500.0], [15.0, 1500.0], [15.0, 1440.0]];
            if with_tail {
                shape.push([515.0, 1440.0]);
            }
            let shape: Vec<_> = shape.into_iter().map(|xy| frame.to_lat_lon(xy)).collect();
            let line = Polyline::from_lat_lon(&shape).unwrap();
            let final_stop = line.cum[3];
            let trace = match_fixes_with_passenger_span(
                &line,
                &fixes,
                &rules(),
                Some(PassengerSpan {
                    stop_s: [0.0, final_stop],
                    edge_s: [25.0, final_stop - 25.0],
                }),
                |_| None,
            );
            let end = final_stop - 25.0;
            let service = service_trace(
                &trace,
                25.0,
                end,
                &rules(),
                300.0,
                &mut IntervalCounts::default(),
            );
            let arrival = service.crossing(end).unwrap().time;
            assert!(
                (631.0..635.0).contains(&arrival),
                "tail {with_tail}, arrival {arrival}"
            );
            assert_eq!(service.speed.last().unwrap().t1, arrival);
        }
    }

    #[test]
    fn terminal_noise_on_a_short_loop_does_not_trigger_the_lookahead() {
        let frame = crate::geo::LocalFrame::new(43.0, -89.0);
        let shape = [
            [0.0, 0.0],
            [0.0, 60.0],
            [15.0, 60.0],
            [15.0, 0.0],
            [-500.0, 0.0],
        ]
        .map(|xy| frame.to_lat_lon(xy));
        let line = Polyline::from_lat_lon(&shape).unwrap();
        let final_stop = line.cum[3];
        for stationary_x in [0.0, 15.0] {
            let fixes = [stationary_x, 12.0, 14.0, 8.0].map(|x| frame.to_lat_lon([x, 0.0]));
            let fixes: Vec<_> = fixes
                .into_iter()
                .enumerate()
                .map(|(i, (lat, lon))| (i as i64 * 20, lat as f32, lon as f32))
                .collect();
            let trace = match_fixes_with_passenger_span(
                &line,
                &fixes,
                &rules(),
                Some(PassengerSpan {
                    stop_s: [0.0, final_stop],
                    edge_s: [25.0, final_stop - 25.0],
                }),
                |_| Some(if stationary_x == 0.0 { 0.0 } else { final_stop }),
            );
            let service = service_trace(
                &trace,
                25.0,
                final_stop - 25.0,
                &rules(),
                300.0,
                &mut IntervalCounts::default(),
            );
            assert!(
                service.coverage.is_empty(),
                "position {stationary_x}, trace {trace:?}"
            );
            assert!(service.terminal_departure(25.0).is_none());
            assert!(service.crossing(final_stop - 25.0).is_none());
        }
    }

    #[test]
    fn terminal_staging_and_travel_beyond_service_are_excluded_symmetrically() {
        let trace = Trace {
            points: vec![
                point(0, 0.0),
                point(20, 50.0),
                point(140, 100.0), // reaches the start boundary
                point(200, 100.0), // stages exactly at the boundary
                point(220, 250.0),
                point(240, 550.0),
                point(260, 850.0), // crosses the end boundary at 700 m
                point(380, 850.0),
                point(400, 900.0),
            ],
            ..Trace::default()
        };
        let mut counts = IntervalCounts::default();
        let service = service_trace(&trace, 100.0, 700.0, &rules(), 300.0, &mut counts);
        assert_eq!(service.speed.first().unwrap().t0, 200.0);
        assert_eq!(service.speed.last().unwrap().t1, 250.0);
        assert_eq!(
            service.speed.iter().map(Interval::meters).sum::<f32>(),
            600.0
        );
        assert_eq!(service.coverage, service.speed);
        assert_eq!(service.terminal_departure(100.0).unwrap().time, 200.0);
        assert_eq!(service.crossing(700.0).unwrap().time, 250.0);
        assert_eq!(counts.layover, 5);
        assert_eq!(counts.layover_s, 350.0);
    }

    #[test]
    fn reporting_gaps_and_impossible_speeds_are_dropped() {
        let trace = Trace {
            points: vec![
                point(0, 0.0),
                point(20, 200.0),
                point(40, 400.0),
                point(400, 900.0), // 360 s gap
                point(420, 1100.0),
                point(421, 1400.0), // 300 m/s
                point(440, 1600.0),
                point(460, 1800.0),
                point(480, 2000.0),
            ],
            ..Trace::default()
        };
        let mut counts = IntervalCounts::default();
        let service = service_trace(&trace, 0.0, 2000.0, &rules(), 300.0, &mut counts);
        assert_eq!(counts.long_gap, 1);
        assert_eq!(counts.too_fast, 1);
        assert!(
            service
                .speed
                .iter()
                .all(|i| i.seconds() <= 180.0 && i.meters() / i.seconds() < 36.0)
        );
    }

    #[test]
    fn long_holds_are_removed_but_ordinary_stops_stay() {
        let mut points = vec![point(0, 0.0), point(20, 200.0)];
        // A signal: 60 s standing still counts as ordinary delay.
        points.push(point(80, 205.0));
        points.push(point(100, 400.0));
        // A 15 minute hold is not traffic.
        for i in 1..=45 {
            points.push(point(100 + i * 20, 400.0 + i as f32 * 0.1));
        }
        points.push(point(1020, 600.0));
        points.push(point(1040, 900.0));
        let trace = Trace {
            points,
            ..Trace::default()
        };
        let mut counts = IntervalCounts::default();
        let service = service_trace(&trace, 0.0, 900.0, &rules(), 300.0, &mut counts);
        assert!(
            service.speed.iter().any(|i| i.t0 == 20.0 && i.t1 == 80.0),
            "signal time stays"
        );
        assert_eq!(counts.standstill, 45);
        assert!(!service.speed.iter().any(|i| i.t0 == 500.0));
        assert!(service.coverage.iter().any(|i| i.t0 == 500.0));
    }

    #[test]
    fn a_crossing_needs_a_supported_pair_even_when_clipping_would_shorten_the_gap() {
        let trace = Trace {
            points: vec![
                point(0, 0.0),
                point(20, 100.0),
                point(400, 500.0),
                point(420, 600.0),
                point(425, 800.0), // impossible speed
                point(445, 900.0),
            ],
            ..Trace::default()
        };
        let mut counts = IntervalCounts::default();
        let service = service_trace(&trace, 400.0, 900.0, &rules(), 300.0, &mut counts);
        assert_eq!(service.crossing(50.0).unwrap().time, 10.0);
        assert!(service.crossing(0.0).is_none(), "no approach evidence");
        assert!(service.crossing(400.0).is_none(), "gap too long");
        assert!(service.crossing(700.0).is_none(), "impossible speed");
        assert!(service.crossing(950.0).is_none(), "never reached it");
        assert_ne!(
            service.crossing(550.0).unwrap().section,
            service.crossing(850.0).unwrap().section
        );
        assert_eq!(
            service.coverage.iter().map(Interval::meters).sum::<f32>(),
            200.0
        );
        assert_eq!(counts.long_gap, 1);
        assert_eq!(counts.too_fast, 1);
    }

    #[test]
    fn sparse_supported_service_counts_for_coverage_without_estimated_speed() {
        let trace = Trace {
            points: vec![point(0, 100.0), point(240, 400.0), point(270, 700.0)],
            ..Trace::default()
        };
        let mut counts = IntervalCounts::default();
        let service = service_trace(&trace, 100.0, 700.0, &rules(), 300.0, &mut counts);
        assert_eq!(service.speed.len(), 1);
        assert_eq!(
            service.coverage.iter().map(Interval::seconds).sum::<f32>(),
            270.0
        );
        assert_eq!(service.crossing(250.0).unwrap().time, 120.0);
        assert!(service.crossing(70.0).is_none(), "already past it");
    }
}

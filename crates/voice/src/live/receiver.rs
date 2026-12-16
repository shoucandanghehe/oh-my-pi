//! Receive Tern's live microphone without opening a local audio device.
//! TSP exchanges exactly one offer and answer, with no trickle ICE messages.

use std::{sync::Arc, time::Duration};

use parking_lot::Mutex;
use rtc::rtp_transceiver::rtp_sender::RtpCodecKind;
use tokio::sync::watch;
use webrtc::{
	media_stream::track_remote::TrackRemote,
	peer_connection::{
		PeerConnection, PeerConnectionEventHandler, RTCIceGatheringState, RTCPeerConnectionState,
		RTCSessionDescription,
	},
};

use super::{audio_peer, read_opus_track};
use crate::VoiceResult;

const RECORDING_RATE: u32 = 16_000;

type AudioCallback = Box<dyn Fn(&[f32]) + Send>;

struct Callbacks {
	audio:   AudioCallback,
	failure: Box<dyn FnOnce(String) + Send>,
}

/// A single receive-only WebRTC call. Callbacks run on the Tokio runtime.
pub struct WebRtcAudioReceiver {
	callbacks: Mutex<Option<Callbacks>>,
	stop:      watch::Sender<()>,
}

impl WebRtcAudioReceiver {
	/// Deliver 16 kHz mono PCM and report terminal media errors after
	/// negotiation.
	pub fn new(
		audio: impl Fn(&[f32]) + Send + 'static,
		failure: impl FnOnce(String) + Send + 'static,
	) -> Self {
		Self {
			callbacks: Mutex::new(Some(Callbacks {
				audio:   Box::new(audio),
				failure: Box::new(failure),
			})),
			stop:      watch::Sender::new(()),
		}
	}

	/// Accept one offer and return the SDP answer including host ICE candidates.
	pub async fn create_answer(&self, offer: String) -> VoiceResult<String> {
		// Subscribe before taking the callbacks. Closing either takes them first
		// or wakes this receiver, including while ICE gathering is pending.
		let mut stop = self.stop.subscribe();
		let callbacks = self
			.callbacks
			.lock()
			.take()
			.ok_or_else(|| "WebRTC audio receiver has already started or closed".to_owned())?;
		let offer = RTCSessionDescription::offer(offer)
			.map_err(|error| format!("Invalid remote microphone SDP offer: {error}"))?;
		let (gathered, ice) = flume::bounded(1);
		let (events, incoming) = flume::unbounded();
		let peer = audio_peer(ReceiverEvents { gathered, events }).await?;
		let answer = tokio::select! {
			biased;
			_ = stop.changed() => Err("WebRTC audio receiver closed during negotiation".to_owned()),
			answer = negotiate(peer.as_ref(), offer, ice) => answer,
		};
		let sdp = match answer {
			Ok(sdp) => sdp,
			Err(error) => {
				let _ = peer.close().await;
				return Err(error);
			},
		};
		// The task owns the peer. Dropping the host handle also wakes it, even
		// when the GC runs on a thread without an ambient Tokio runtime.
		tokio::spawn(async move {
			tokio::select! {
				biased;
				_ = stop.changed() => {},
				result = receive(incoming, callbacks.audio) => {
					if let Err(error) = result {
						(callbacks.failure)(error);
					}
				},
			}
			let _ = peer.close().await;
		});
		Ok(sdp)
	}

	/// Cancel negotiation or recording and wait for the peer to release its
	/// sockets.
	pub async fn close(&self) {
		self.callbacks.lock().take();
		self.stop.send_replace(());
		self.stop.closed().await;
	}
}

struct ReceiverEvents {
	gathered: flume::Sender<()>,
	events:   flume::Sender<VoiceResult<Arc<dyn TrackRemote>>>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for ReceiverEvents {
	async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
		if state == RTCIceGatheringState::Complete {
			let _ = self.gathered.try_send(());
		}
	}

	async fn on_track(&self, track: Arc<dyn TrackRemote>) {
		if track.kind().await == RtpCodecKind::Audio {
			let _ = self.events.send(Ok(track));
		}
	}

	async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
		if matches!(
			state,
			RTCPeerConnectionState::Failed
				| RTCPeerConnectionState::Closed
				| RTCPeerConnectionState::Disconnected
		) {
			let _ = self
				.events
				.send(Err(format!("Remote microphone WebRTC connection {state}")));
		}
	}
}

async fn negotiate(
	peer: &dyn PeerConnection,
	offer: RTCSessionDescription,
	ice: flume::Receiver<()>,
) -> VoiceResult<String> {
	peer
		.set_remote_description(offer)
		.await
		.map_err(|error| format!("Failed to apply remote microphone offer: {error}"))?;
	let answer = peer
		.create_answer(None)
		.await
		.map_err(|error| format!("Failed to create remote microphone answer: {error}"))?;
	peer
		.set_local_description(answer)
		.await
		.map_err(|error| format!("Failed to install remote microphone answer: {error}"))?;
	tokio::time::timeout(Duration::from_secs(5), ice.recv_async())
		.await
		.map_err(|_| "Timed out gathering remote microphone ICE candidates".to_owned())?
		.map_err(|_| "Remote microphone closed during ICE gathering".to_owned())?;
	peer
		.local_description()
		.await
		.map(|answer| answer.sdp)
		.filter(|sdp| sdp.lines().any(|line| line.starts_with("a=candidate:")))
		.ok_or_else(|| "No local ICE candidates for the remote microphone".to_owned())
}

async fn receive(
	incoming: flume::Receiver<VoiceResult<Arc<dyn TrackRemote>>>,
	audio: AudioCallback,
) -> VoiceResult<()> {
	let next_track = async || {
		incoming
			.recv_async()
			.await
			.map_err(|_| "Remote microphone WebRTC peer stopped".to_owned())?
	};
	let track = next_track().await?;
	tokio::select! {
		second = next_track() => {
			second?;
			Err("Remote microphone sent more than one audio track".to_owned())
		},
		result = read_opus_track(track.as_ref(), RECORDING_RATE, move |decoder, packet| {
			decoder.push(packet.header.sequence_number, &packet.payload, |samples| {
				audio(samples);
				true
			})
		}) => result,
	}
}

#[cfg(test)]
mod tests {
	use std::time::Instant;

	use bytes::Bytes;
	use etude::{Application, Channels, Encoder};
	use rtc::media::Sample;
	use webrtc::data_channel::DataChannelEvent;

	use super::*;
	use crate::live::{
		DATA_CHANNEL_LABEL, MAX_ENCODED_OPUS_BYTES, MIC_PACKET_DURATION, OUTPUT_SAMPLE_RATE,
		microphone_track, negotiated_payload_type,
	};

	struct Microphone;
	impl PeerConnectionEventHandler for Microphone {}

	/// Tern returns its offer before gathering candidates. The connection must
	/// work using just our answer, with no second signaling round or devices.
	#[tokio::test]
	async fn tern_offer_receives_mono_pcm_at_16khz_without_trickle_ice() {
		let mic = audio_peer(Microphone).await.unwrap();
		let track = microphone_track(42).unwrap();
		let sender = mic.add_track(track.clone()).await.unwrap();
		let channel = mic
			.create_data_channel(DATA_CHANNEL_LABEL, None)
			.await
			.unwrap();
		let offer = mic.create_offer(None).await.unwrap();
		let sdp = offer.sdp.clone();
		mic.set_local_description(offer).await.unwrap();

		let (audio, frames) = flume::unbounded();
		let errors = audio.clone();
		let receiver = WebRtcAudioReceiver::new(
			move |samples| audio.send(Ok(samples.to_vec())).unwrap(),
			move |error| errors.send(Err(error)).unwrap(),
		);
		let answer = receiver.create_answer(sdp).await.unwrap();
		assert!(answer.lines().any(|line| line.starts_with("a=candidate:")));
		assert!(answer.lines().any(|line| line == "a=recvonly"));
		mic.set_remote_description(RTCSessionDescription::answer(answer).unwrap())
			.await
			.unwrap();

		let pcm = tokio::time::timeout(Duration::from_secs(10), async {
			// The local Connected event can precede the far side installing
			// SRTP keys. Wait for a round trip before sending the sole packet.
			assert!(matches!(channel.poll().await, Some(DataChannelEvent::OnOpen)));
			let payload_type = negotiated_payload_type(sender.as_ref()).await.unwrap();
			let mut encoder =
				Encoder::new(OUTPUT_SAMPLE_RATE, Channels::Mono, Application::Voip).unwrap();
			let speech: Vec<f32> = (0..960).map(|i| (i as f32 * 0.1).sin() * 0.3).collect();
			let mut data = [0; MAX_ENCODED_OPUS_BYTES];
			let length = encoder.encode_float(&speech, &mut data).unwrap();
			let sample = Sample {
				data: Bytes::copy_from_slice(&data[..length]),
				duration: MIC_PACKET_DURATION,
				..Sample::new(Instant::now())
			};
			track
				.write_sample(42, payload_type, &sample, &[])
				.await
				.unwrap();
			frames.recv_async().await.unwrap().unwrap()
		})
		.await
		.expect("microphone audio arrives");
		assert_eq!(pcm.len(), 320, "20 ms at 16 kHz, one channel");
		assert!(pcm.iter().any(|sample| sample.abs() > 0.05), "decoded speech is audible");
		receiver.close().await;
		mic.close().await.unwrap();
		assert!(frames.is_disconnected(), "close releases the callbacks");
	}
}
